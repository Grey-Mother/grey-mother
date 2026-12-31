// NOTE: github.com and api.github.com for the test, in the shapes of forge's tests/utils/github.ts and the agent's test/helpers.ts
import { logLine, readJson, sendJson, serveTls } from './server.mjs';
import { execFile, execFileSync, spawn } from 'child_process';
import { createPublicKey, randomUUID, verify } from 'crypto';
import { mkdtempSync, readFileSync } from 'fs';
import { pipeline } from 'stream/promises';
import { buffer } from 'stream/consumers';
import { promisify } from 'util';
import { once } from 'events';
import { tmpdir } from 'os';
import { join } from 'path';

export const INSTALLATION_ID = 7;
const APP_SLUG = 'forge-e2e';
const BOT = `${APP_SLUG}[bot]`;
const TOKEN_TTL_MS = 3_600_000;
const PAGE_SIZE = 30;
const HEADERS_END = '\r\n\r\n';
const NOT_FOUND = { status: 404, body: { message: 'Not Found' } };
const BAD_CREDENTIALS = { status: 401, body: { message: 'Bad credentials' } };
const NOT_MERGEABLE = { status: 405, body: { message: 'Pull Request is not mergeable' } };
const STALE_HEAD = { status: 409, body: { message: 'Head branch was modified. Review and try the merge again.' } };
const NO_NODE = { status: 200, body: { data: null, errors: [{ message: 'Could not resolve to a node' }] } };
const REVIEW_STATES = { COMMENT: 'COMMENTED', APPROVE: 'APPROVED', REQUEST_CHANGES: 'CHANGES_REQUESTED' };
const GIT_PATH = /^\/([^/]+\/[^/]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/;
const AUTHOR = { GIT_AUTHOR_NAME: BOT, GIT_AUTHOR_EMAIL: 'bot@example.com', GIT_COMMITTER_NAME: BOT, GIT_COMMITTER_EMAIL: 'bot@example.com' };
const run = promisify(execFile);
const isOpen = ({ state }) => state === 'open';
const isMerged = ({ merged_at }) => merged_at !== null;
const isRaw = ({ text }) => text !== undefined;
const isAll = (state) => state === 'all';
const isPush = (service) => service === 'git-receive-pack';
const isSame = (one, other) => one.toLowerCase() === other.toLowerCase();

function dirOf({ root }, repository) {
  const dir = join(root, `${repository}.git`);

  return dir;
}

async function git(github, repository, ...args) {
  const dir = dirOf(github, repository);
  const env = { ...process.env, ...AUTHOR };
  const { stdout } = await run('git', ['-C', dir, ...args], { env });
  const text = stdout.trim();

  return text;
}

function seed(github) {
  const { repository } = github;
  const dir = dirOf(github, repository);
  const env = { ...process.env, ...AUTHOR };
  const inRepository = (args, input = '') => execFileSync('git', ['-C', dir, ...args], { env, input, encoding: 'utf8' }).trim();

  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', dir]);

  const blob = inRepository(['hash-object', '-w', '--stdin'], `# ${repository}\n`);
  const tree = inRepository(['mktree'], `100644 blob ${blob}\tREADME.md\n`);
  const commit = inRepository(['commit-tree', tree, '-m', 'chore: start']);

  inRepository(['update-ref', 'refs/heads/main', commit]);
}

function isApp({ appId, key }, token) {
  const [header = '', payload = '', signature = ''] = token.split('.');
  const signed = Buffer.from(`${header}.${payload}`);
  const bytes = Buffer.from(signature, 'base64url');

  if (!signature || !verify('RSA-SHA256', signed, key, bytes)) return false;

  const claims = Buffer.from(payload, 'base64url').toString();
  const { iss, exp } = JSON.parse(claims);
  const isValid = String(iss) === appId && exp * 1_000 > Date.now();

  return isValid;
}

function bearerOf({ headers: { authorization = '' } }) {
  const token = authorization.replace(/^(Bearer|token) /, '');

  return token;
}

// NOTE: git sends the token as the password of any user
function passwordOf({ headers: { authorization = '' } }) {
  const encoded = authorization.replace(/^Basic /, '');
  const credentials = Buffer.from(encoded, 'base64').toString();
  const start = credentials.indexOf(':') + 1;
  const password = credentials.slice(start);

  return password;
}

function findPull({ pulls }, repository, number) {
  const wanted = Number(number);
  const pull = [...pulls.values()].find((one) => isSame(one.repository, repository) && one.number === wanted);

  return pull;
}

const nodeIdOf = ({ repository, number }) => `PR_${repository}#${number}`;
const stateOf = (pull) => (isMerged(pull) ? 'MERGED' : pull.state.toUpperCase());

// NOTE: a pull request is replaced, never changed; `changes` go on top of its newest version, as git may have taken a while
function savePull({ pulls }, pull, changes = {}) {
  const id = nodeIdOf(pull);
  const saved = { ...pull, ...pulls.get(id), ...changes };

  pulls.set(id, saved);

  return saved;
}

function toPull(pull) {
  const { repository, number, title, body, draft, state, merged_at, branch, sha, base } = pull;
  const node_id = nodeIdOf(pull);
  const merged = isMerged(pull);
  const view = {
    number,
    node_id,
    html_url: `https://github.com/${repository}/pull/${number}`,
    title,
    body,
    draft,
    state,
    merged,
    merged_at,
    merged_by: merged_at && { login: BOT },
    user: { login: BOT },
    head: { ref: branch, sha, repo: { full_name: repository } },
    base: { ref: base, repo: { full_name: repository } },
  };

  return view;
}

// NOTE: GitHub keeps the head of every pull request in a ref too, which the review agent fetches
async function readHead(github, { repository, branch, number }) {
  const sha = await git(github, repository, 'rev-parse', `refs/heads/${branch}`);

  await git(github, repository, 'update-ref', `refs/pull/${number}/head`, sha);

  return sha;
}

async function isPushed(github, repository, branch) {
  try {
    await git(github, repository, 'rev-parse', '--verify', `refs/heads/${branch}`);

    return true;
  } catch (err) {
    github.log({ repository, branch, failed: err.stderr });

    return false;
  }
}

async function openPull(github, [repository], { body: { title, body = '', head, base, draft = false } }) {
  const isKnown = await isPushed(github, repository, head);

  if (!isKnown) return { status: 422, body: { message: `Validation Failed: no branch ${head}` } };

  const { length: earlier } = [...github.pulls.values()].filter((one) => one.repository === repository);
  const number = earlier + 1;
  const sha = await readHead(github, { repository, branch: head, number });
  const pull = savePull(github, { repository, number, title, body, draft, state: 'open', merged_at: null, branch: head, sha, base, reviews: [] });
  const view = toPull(pull);

  return { status: 201, body: view };
}

function listPulls({ pulls }, [repository], { query }) {
  const { head = '', state = 'open' } = Object.fromEntries(query);
  const [, branch] = head.split(':');
  const matching = [...pulls.values()].filter((one) => one.repository === repository && (!branch || one.branch === branch) && (isAll(state) || one.state === state));
  const listed = matching.reverse().map(toPull);

  return { status: 200, body: listed };
}

function getPull(_github, pull) {
  const view = toPull(pull);

  return { status: 200, body: view };
}

function updatePull(github, pull, { body: { state = pull.state, title = pull.title, body = pull.body } }) {
  const updated = savePull(github, pull, { state, title, body });
  const view = toPull(updated);

  return { status: 200, body: view };
}

function postReview(github, pull, { body: { body = '', event = 'COMMENT' } }) {
  const { repository, number, sha, reviews } = pull;
  const id = reviews.length + 1;
  const submitted_at = new Date().toISOString();
  const review = {
    id,
    user: { login: BOT },
    body,
    state: REVIEW_STATES[event],
    commit_id: sha,
    submitted_at,
    html_url: `https://github.com/${repository}/pull/${number}#pullrequestreview-${id}`,
  };

  savePull(github, pull, { reviews: [...reviews, review] });

  return { status: 200, body: review };
}

function listReviews(_github, { reviews }, { query }) {
  const { per_page = PAGE_SIZE, page = 1 } = Object.fromEntries(query);
  const size = Number(per_page);
  const start = (Number(page) - 1) * size;
  const listed = reviews.slice(start, start + size);

  return { status: 200, body: listed };
}

async function mergePull(github, pull, { body: { sha = pull.sha, commit_title: title = pull.title } }) {
  if (!isOpen(pull) || pull.draft) return NOT_MERGEABLE;

  if (sha !== pull.sha) return STALE_HEAD;

  const { repository, base } = pull;
  const parent = await git(github, repository, 'rev-parse', `refs/heads/${base}`);
  const tree = await git(github, repository, 'merge-tree', '--write-tree', parent, pull.sha);
  const commit = await git(github, repository, 'commit-tree', tree, '-p', parent, '-m', title);
  const merged_at = new Date().toISOString();

  await git(github, repository, 'update-ref', `refs/heads/${base}`, commit, parent);
  savePull(github, pull, { state: 'closed', merged_at });

  return { status: 200, body: { sha: commit, merged: true, message: 'Pull Request successfully merged' } };
}

// NOTE: every commit has one check, and it passed
function checksOf(pull) {
  const state = stateOf(pull);
  const workflowRun = { databaseId: 1, event: 'push', url: 'https://github.com/runs/1', workflow: { databaseId: 1, name: 'CI' } };
  const checkRun = {
    __typename: 'CheckRun',
    databaseId: 1,
    name: 'test',
    status: 'COMPLETED',
    conclusion: 'SUCCESS',
    detailsUrl: 'https://github.com/checks/test',
    checkSuite: { app: { slug: 'github-actions' }, workflowRun },
  };

  const commit = {
    oid: pull.sha,
    checkSuites: { totalCount: 1, nodes: [{ status: 'COMPLETED', conclusion: 'SUCCESS', checkRuns: { totalCount: 1 }, workflowRun }] },
    statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [checkRun] } },
  };

  return { state, isDraft: pull.draft, commits: { nodes: [{ commit }] } };
}

// NOTE: forge counts only what people decided, and nobody but the App reviews here
function reviewsOf(pull) {
  const state = stateOf(pull);

  return { state, headRefOid: pull.sha, baseRefName: pull.base, mergeable: 'MERGEABLE', latestOpinionatedReviews: { nodes: [] }, reviews: { nodes: [] } };
}

function markReady(github, pull) {
  savePull(github, pull, { draft: false });

  return { markPullRequestReadyForReview: { clientMutationId: null } };
}

const QUERIES = {
  markPullRequestReadyForReview: markReady,
  latestOpinionatedReviews: (_github, pull) => ({ repository: { pullRequest: reviewsOf(pull) } }),
  statusCheckRollup: (_github, pull) => ({ repository: { pullRequest: checksOf(pull) } }),
};

function graphql(github, _params, { body: { query = '', variables = {} } }) {
  const { id, owner, name, number } = variables;
  const pull = id ? github.pulls.get(id) : findPull(github, `${owner}/${name}`, number);
  const field = Object.keys(QUERIES).find((one) => query.includes(one));

  if (!field) return undefined;

  if (!pull) return NO_NODE;

  const data = QUERIES[field](github, pull);

  return { status: 200, body: { data } };
}

function getInstallation({ owner }, [login]) {
  const isInstalled = isSame(login, owner);
  const reply = isInstalled ? { status: 200, body: { id: INSTALLATION_ID } } : NOT_FOUND;

  return reply;
}

function listInstallations({ owner }) {
  return { status: 200, body: [{ id: INSTALLATION_ID, account: { login: owner }, target_type: 'Organization' }] };
}

function getApp({ owner }) {
  return { status: 200, body: { slug: APP_SLUG, owner: { login: owner } } };
}

function mintToken({ repository, tokens }, _params, { body: { permissions = {} } }) {
  const token = `ghs_${randomUUID().replaceAll('-', '')}`;
  const expiry = Date.now() + TOKEN_TTL_MS;
  const expires_at = new Date(expiry).toISOString();

  tokens.add(token);

  return { status: 201, body: { token, expires_at, permissions, repositories: [{ full_name: repository }] } };
}

function revokeToken({ tokens }, _params, { token }) {
  tokens.delete(token);

  return { status: 204 };
}

function listRepositories({ repository }) {
  const pushed_at = new Date().toISOString();
  const listed = {
    full_name: repository,
    description: 'Made for the end-to-end test',
    language: null,
    topics: [],
    default_branch: 'main',
    archived: false,
    pushed_at,
  };

  return { status: 200, body: { total_count: 1, repositories: [listed] } };
}

async function readFile(github, [repository, path], { query }) {
  const { ref = 'main' } = Object.fromEntries(query);

  try {
    const text = await git(github, repository, 'show', `${ref}:${path}`);

    return { status: 200, text };
  } catch (err) {
    github.log({ repository, file: path, failed: err.stderr });

    return NOT_FOUND;
  }
}

function onPull(handle) {
  const handler = (github, [repository, number], request) => {
    const pull = findPull(github, repository, number);
    const reply = pull ? handle(github, pull, request) : NOT_FOUND;

    return reply;
  };

  return handler;
}

const APP_ROUTES = [
  { method: 'GET', path: /^\/orgs\/([^/]+)\/installation$/, handle: getInstallation },
  { method: 'GET', path: /^\/app\/installations$/, handle: listInstallations },
  { method: 'GET', path: /^\/app$/, handle: getApp },
  { method: 'POST', path: new RegExp(`^/app/installations/${INSTALLATION_ID}/access_tokens$`), handle: mintToken },
];

const TOKEN_ROUTES = [
  { method: 'DELETE', path: /^\/installation\/token$/, handle: revokeToken },
  { method: 'GET', path: /^\/installation\/repositories$/, handle: listRepositories },
  { method: 'GET', path: /^\/repos\/([^/]+\/[^/]+)\/pulls$/, handle: listPulls },
  { method: 'POST', path: /^\/repos\/([^/]+\/[^/]+)\/pulls$/, handle: openPull },
  { method: 'GET', path: /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/, handle: onPull(getPull) },
  { method: 'PATCH', path: /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/, handle: onPull(updatePull) },
  { method: 'PUT', path: /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/merge$/, handle: onPull(mergePull) },
  { method: 'GET', path: /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/reviews$/, handle: onPull(listReviews) },
  { method: 'POST', path: /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/reviews$/, handle: onPull(postReview) },
  { method: 'GET', path: /^\/repos\/([^/]+\/[^/]+)\/contents\/(.+)$/, handle: readFile },
  { method: 'GET', path: /^\/repos\/([^/]+\/[^/]+)\/releases$/, handle: () => ({ status: 200, body: [] }) },
  { method: 'POST', path: /^\/graphql$/, handle: graphql },
];

async function replyTo(github, req, { pathname, searchParams: query }) {
  const body = await readJson(req);
  const token = bearerOf(req);
  const matches = ({ method, path }) => method === req.method && path.test(pathname);
  const appRoute = APP_ROUTES.find(matches);
  const route = appRoute ?? TOKEN_ROUTES.find(matches);

  if (!route) return undefined;

  const isAllowed = appRoute ? isApp(github, token) : github.tokens.has(token);

  if (!isAllowed) return BAD_CREDENTIALS;

  const params = pathname.match(route.path).slice(1).map(decodeURIComponent);
  const reply = await route.handle(github, params, { body, query, token });

  return reply;
}

async function answerApi(github, req, res, url) {
  const reply = await replyTo(github, req, url);
  const answer = reply ?? NOT_FOUND;
  const { status, body, text } = answer;

  github.log({ method: req.method, path: url.pathname, status, ...(!reply && { unknown: true }) });

  if (isRaw(answer)) res.writeHead(status, { 'Content-Type': 'application/vnd.github.raw+json' }).end(text);
  else sendJson(res, status, body);
}

// NOTE: REMOTE_USER is needed, as git takes a push only from someone who signed in
async function askBackend({ root }, req, { search }, repository, service) {
  const env = {
    PATH: process.env.PATH,
    GIT_PROJECT_ROOT: root,
    GIT_HTTP_EXPORT_ALL: '1',
    PATH_INFO: `/${repository}.git/${service}`,
    QUERY_STRING: search.slice(1),
    REQUEST_METHOD: req.method,
    CONTENT_TYPE: req.headers['content-type'] ?? '',
    HTTP_CONTENT_ENCODING: req.headers['content-encoding'] ?? '',
    GIT_PROTOCOL: req.headers['git-protocol'] ?? '',
    REMOTE_USER: BOT,
  };

  const child = spawn('git', ['http-backend'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  const [output] = await Promise.all([buffer(child.stdout), pipeline(req, child.stdin), once(child, 'close')]);

  return output;
}

// NOTE: git's own server program speaks CGI: headers, an empty line, then the body
function parseCgi(output) {
  const end = output.indexOf(HEADERS_END);
  const lines = output.subarray(0, end).toString().split('\r\n');
  const fields = lines.map((line) => line.split(/: (.*)/));
  const { Status: line = '200', ...headers } = Object.fromEntries(fields);
  const status = parseInt(line, 10);
  const body = output.subarray(end + HEADERS_END.length);

  return { status, headers, body };
}

async function updateHeads(github, repository) {
  const open = [...github.pulls.values()].filter((one) => one.repository === repository && isOpen(one));

  for (const pull of open) {
    const sha = await readHead(github, pull);

    savePull(github, pull, { sha });
  }
}

async function answerGit(github, req, res, url, [, repository, service]) {
  const password = passwordOf(req);
  const isKnown = github.tokens.has(password);

  github.log({ method: req.method, path: url.pathname, status: isKnown ? 200 : 401 });

  if (!isKnown) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="GitHub"' }).end();

    return;
  }

  const output = await askBackend(github, req, url, repository, service);
  const { status, headers, body } = parseCgi(output);

  if (isPush(service)) await updateHeads(github, repository);

  res.writeHead(status, headers).end(body);
}

// NOTE: `publicKey` is that of the App `appId`; `repository` is owner/name, made with one commit on main
export function createGitHub({ appId, publicKey, repository, log }) {
  const prefix = join(tmpdir(), 'fake-github-');
  const root = mkdtempSync(prefix);
  const key = createPublicKey(publicKey);
  const [owner] = repository.split('/');
  const github = { appId, key, repository, owner, root, log, tokens: new Set(), pulls: new Map() };

  async function handle(req, res) {
    const url = new URL(req.url, 'https://github.com');
    const match = url.pathname.match(GIT_PATH);

    if (match) await answerGit(github, req, res, url, match);
    else await answerApi(github, req, res, url);
  }

  seed(github);

  return { handle, root };
}

if (import.meta.main) {
  const { APP_ID, APP_PUBLIC_KEY, REPOSITORY } = process.env;
  const publicKey = readFileSync(APP_PUBLIC_KEY);
  const { handle } = createGitHub({ appId: APP_ID, publicKey, repository: REPOSITORY, log: logLine });

  serveTls(handle);
}
