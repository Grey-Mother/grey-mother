// A stand-in for github.com and api.github.com: git over HTTPS on real bare repositories, and the
// part of the API that forge and the agents call. The answers have the shapes of forge's
// tests/utils/github.ts and the agent's test/helpers.ts.
import { logLine, readJson, sendJson, serveTls } from './server.mjs';
import { execFile, execFileSync, spawn } from 'child_process';
import { createPublicKey, randomUUID, verify } from 'crypto';
import { mkdtempSync, readFileSync } from 'fs';
import { pipeline } from 'stream/promises';
import { promisify } from 'util';
import { tmpdir } from 'os';
import { join } from 'path';

const INSTALLATION_ID = 7;
const APP_SLUG = 'forge-e2e';
const BOT = `${APP_SLUG}[bot]`;
const TOKEN_TTL_MS = 3_600_000;
const NOT_FOUND = { status: 404, body: { message: 'Not Found' } };
const BAD_CREDENTIALS = { status: 401, body: { message: 'Bad credentials' } };
const GIT_PATH = /^\/([^/]+\/[^/]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/;
const AUTHOR = { GIT_AUTHOR_NAME: BOT, GIT_AUTHOR_EMAIL: 'bot@example.com', GIT_COMMITTER_NAME: BOT, GIT_COMMITTER_EMAIL: 'bot@example.com' };

const run = promisify(execFile);

/**
 * `repositories` are owner/name, each made with one commit on main. `appId` and `publicKey` are
 * those of the GitHub App: a JWT another key signed is refused. `log` gets an entry per request.
 */
export function createGitHub({ appId, publicKey, repositories, log }) {
  const root = mkdtempSync(join(tmpdir(), 'fake-github-'));
  const key = createPublicKey(publicKey);
  const owner = repositories[0].split('/')[0];
  const tokens = new Set();
  const pulls = [];

  const dirOf = (repository) => join(root, `${repository}.git`);

  async function git(repository, ...args) {
    const { stdout } = await run('git', ['-C', dirOf(repository), ...args], { env: { ...process.env, ...AUTHOR } });
    const text = stdout.trim();

    return text;
  }

  function seed(repository) {
    const env = { ...process.env, ...AUTHOR };
    const dir = dirOf(repository);
    const inRepository = (args, input = '') => execFileSync('git', ['-C', dir, ...args], { env, input, encoding: 'utf8' }).trim();

    execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', dir]);

    const blob = inRepository(['hash-object', '-w', '--stdin'], `# ${repository}\n`);
    const tree = inRepository(['mktree'], `100644 blob ${blob}\tREADME.md\n`);
    const commit = inRepository(['commit-tree', tree, '-m', 'chore: start']);

    inRepository(['update-ref', 'refs/heads/main', commit]);
  }

  // ---- Who asks ----

  function isApp(token) {
    const [header = '', payload = '', signature = ''] = token.split('.');

    if (!signature || !verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), key, Buffer.from(signature, 'base64url'))) return false;

    const { iss, exp } = JSON.parse(Buffer.from(payload, 'base64url'));
    const valid = String(iss) === appId && exp * 1_000 > Date.now();

    return valid;
  }

  function bearerOf({ headers: { authorization = '' } }) {
    const token = authorization.replace(/^(Bearer|token) /, '');

    return token;
  }

  // NOTE: git sends the token as the password of any user
  function passwordOf({ headers: { authorization = '' } }) {
    const credentials = Buffer.from(authorization.replace(/^Basic /, ''), 'base64').toString();
    const password = credentials.slice(credentials.indexOf(':') + 1);

    return password;
  }

  // ---- Pull requests ----

  const find = (repository, number) => pulls.find((pull) => pull.repository.toLowerCase() === repository.toLowerCase() && pull.number === Number(number));

  const stateOf = ({ merged_at, state }) => (merged_at ? 'MERGED' : state.toUpperCase());

  function toPull({ repository, number, title, body, draft, state, merged_at, branch, sha, base }) {
    const pull = {
      number,
      node_id: `PR_${repository}#${number}`,
      html_url: `https://github.com/${repository}/pull/${number}`,
      title,
      body,
      draft,
      state,
      merged: merged_at !== null,
      merged_at,
      merged_by: merged_at && { login: BOT },
      user: { login: BOT },
      head: { ref: branch, sha, repo: { full_name: repository } },
      base: { ref: base, repo: { full_name: repository } },
    };

    return pull;
  }

  // NOTE: GitHub keeps the head of every pull request in a ref too, which the review agent fetches
  async function readHead(pull) {
    pull.sha = await git(pull.repository, 'rev-parse', `refs/heads/${pull.branch}`);
    await git(pull.repository, 'update-ref', `refs/pull/${pull.number}/head`, pull.sha);
  }

  async function openPull([repository], { title, body = '', head, base, draft = false }) {
    const isPushed = await git(repository, 'rev-parse', '--verify', `refs/heads/${head}`).then(
      () => true,
      () => false,
    );

    if (!isPushed) return { status: 422, body: { message: `Validation Failed: no branch ${head}` } };

    const number = pulls.filter((pull) => pull.repository === repository).length + 1;
    const pull = { repository, number, title, body, draft, state: 'open', merged_at: null, branch: head, base, reviews: [] };

    await readHead(pull);
    pulls.push(pull);

    return { status: 201, body: toPull(pull) };
  }

  function listPulls([repository], _body, query) {
    const [, branch] = (query.get('head') ?? '').split(':');
    const state = query.get('state') ?? 'open';
    const listed = pulls
      .filter((pull) => pull.repository === repository && (!branch || pull.branch === branch) && (state === 'all' || pull.state === state))
      .reverse()
      .map(toPull);

    return { status: 200, body: listed };
  }

  function updatePull(pull, { state = pull.state, title = pull.title, body = pull.body }) {
    Object.assign(pull, { state, title, body });

    return { status: 200, body: toPull(pull) };
  }

  function postReview(pull, { body = '', event = 'COMMENT' }) {
    const id = pull.reviews.length + 1;
    const states = { COMMENT: 'COMMENTED', APPROVE: 'APPROVED', REQUEST_CHANGES: 'CHANGES_REQUESTED' };
    const review = {
      id,
      user: { login: BOT },
      body,
      state: states[event],
      commit_id: pull.sha,
      submitted_at: new Date().toISOString(),
      html_url: `https://github.com/${pull.repository}/pull/${pull.number}#pullrequestreview-${id}`,
    };

    pull.reviews.push(review);

    return { status: 200, body: review };
  }

  function listReviews(pull, _body, query) {
    const size = Number(query.get('per_page') ?? 30);
    const start = (Number(query.get('page') ?? 1) - 1) * size;

    return { status: 200, body: pull.reviews.slice(start, start + size) };
  }

  async function mergePull(pull, { sha, commit_title: title = pull.title }) {
    if (pull.state !== 'open' || pull.draft) return { status: 405, body: { message: 'Pull Request is not mergeable' } };

    if (sha && sha !== pull.sha) return { status: 409, body: { message: 'Head branch was modified. Review and try the merge again.' } };

    const { repository, base } = pull;
    const parent = await git(repository, 'rev-parse', `refs/heads/${base}`);
    const tree = await git(repository, 'merge-tree', '--write-tree', parent, pull.sha);
    const commit = await git(repository, 'commit-tree', tree, '-p', parent, '-m', title);

    await git(repository, 'update-ref', `refs/heads/${base}`, commit, parent);
    Object.assign(pull, { state: 'closed', merged_at: new Date().toISOString() });

    return { status: 200, body: { sha: commit, merged: true, message: 'Pull Request successfully merged' } };
  }

  // ---- GraphQL ----

  // NOTE: the one check of every commit, passed
  function checksOf({ sha, draft, ...pull }) {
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
      oid: sha,
      checkSuites: { totalCount: 1, nodes: [{ status: 'COMPLETED', conclusion: 'SUCCESS', checkRuns: { totalCount: 1 }, workflowRun }] },
      statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [checkRun] } },
    };

    return { state: stateOf(pull), isDraft: draft, commits: { nodes: [{ commit }] } };
  }

  // NOTE: forge counts only what people decided, and nobody but the App reviews here
  function reviewsOf({ sha, base, ...pull }) {
    return { state: stateOf(pull), headRefOid: sha, baseRefName: base, mergeable: 'MERGEABLE', latestOpinionatedReviews: { nodes: [] }, reviews: { nodes: [] } };
  }

  function graphql(_params, { query = '', variables = {} }) {
    const { id, owner: login, name, number } = variables;
    const pull = id ? pulls.find((one) => toPull(one).node_id === id) : find(`${login}/${name}`, number);

    if (!pull) return { status: 200, body: { data: null, errors: [{ message: 'Could not resolve to a node' }] } };

    if (query.includes('markPullRequestReadyForReview')) {
      pull.draft = false;

      return { status: 200, body: { data: { markPullRequestReadyForReview: { clientMutationId: null } } } };
    }

    if (query.includes('latestOpinionatedReviews')) return { status: 200, body: { data: { repository: { pullRequest: reviewsOf(pull) } } } };

    if (query.includes('statusCheckRollup')) return { status: 200, body: { data: { repository: { pullRequest: checksOf(pull) } } } };

    return undefined;
  }

  // ---- The other calls ----

  function mintToken(_params, { permissions = {}, repositories: names }) {
    const token = `ghs_${randomUUID().replaceAll('-', '')}`;
    const listed = names ? names.map((name) => `${owner}/${name}`) : repositories;

    tokens.add(token);

    return {
      status: 201,
      body: { token, expires_at: new Date(Date.now() + TOKEN_TTL_MS).toISOString(), permissions, repositories: listed.map((full_name) => ({ full_name })) },
    };
  }

  function revokeToken(_params, _body, _query, token) {
    tokens.delete(token);

    return { status: 204 };
  }

  function listRepositories() {
    const listed = repositories.map((full_name) => ({
      full_name,
      description: 'Made for the end-to-end test',
      language: null,
      topics: [],
      default_branch: 'main',
      archived: false,
      pushed_at: new Date().toISOString(),
    }));

    return { status: 200, body: { total_count: listed.length, repositories: listed } };
  }

  async function readFile([repository, path], _body, query) {
    try {
      const text = await git(repository, 'show', `${query.get('ref') ?? 'main'}:${path}`);

      return { status: 200, text };
    } catch {
      // NOTE: git fails for a file that is not there, which forge asks for and takes a 404 for
      return NOT_FOUND;
    }
  }

  // NOTE: only the organization itself has the App, so a wrong GITHUB_ORG fails as on GitHub
  const appRoutes = [
    ['GET', /^\/orgs\/([^/]+)\/installation$/, ([login]) => (login.toLowerCase() === owner.toLowerCase() ? { status: 200, body: { id: INSTALLATION_ID } } : NOT_FOUND)],
    ['GET', /^\/app\/installations$/, () => ({ status: 200, body: [{ id: INSTALLATION_ID, account: { login: owner }, target_type: 'Organization' }] })],
    ['GET', /^\/app$/, () => ({ status: 200, body: { slug: APP_SLUG, owner: { login: owner } } })],
    ['POST', new RegExp(`^/app/installations/${INSTALLATION_ID}/access_tokens$`), mintToken],
  ];

  const onPull =
    (handle) =>
    ([repository, number], ...rest) => {
      const pull = find(repository, number);
      const reply = pull ? handle(pull, ...rest) : NOT_FOUND;

      return reply;
    };

  const tokenRoutes = [
    ['DELETE', /^\/installation\/token$/, revokeToken],
    ['GET', /^\/installation\/repositories$/, listRepositories],
    ['GET', /^\/repos\/([^/]+\/[^/]+)\/pulls$/, listPulls],
    ['POST', /^\/repos\/([^/]+\/[^/]+)\/pulls$/, openPull],
    ['GET', /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/, onPull((pull) => ({ status: 200, body: toPull(pull) }))],
    ['PATCH', /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/, onPull(updatePull)],
    ['PUT', /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/merge$/, onPull(mergePull)],
    ['GET', /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/reviews$/, onPull(listReviews)],
    ['POST', /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/reviews$/, onPull(postReview)],
    ['GET', /^\/repos\/([^/]+\/[^/]+)\/contents\/(.+)$/, readFile],
    ['GET', /^\/repos\/([^/]+\/[^/]+)\/releases$/, () => ({ status: 200, body: [] })],
    ['POST', /^\/graphql$/, graphql],
  ];

  async function replyTo(req, { pathname, searchParams }) {
    const body = await readJson(req);
    const token = bearerOf(req);

    for (const [routes, isAllowed] of [
      [appRoutes, isApp],
      [tokenRoutes, (one) => tokens.has(one)],
    ]) {
      const route = routes.find(([method, pattern]) => method === req.method && pattern.test(pathname));

      if (route && !isAllowed(token)) return BAD_CREDENTIALS;

      if (route) return route[2](pathname.match(route[1]).slice(1).map(decodeURIComponent), body, searchParams, token);
    }

    return undefined;
  }

  async function answerApi(req, res, url) {
    const reply = await replyTo(req, url);
    const { status, body, text } = reply ?? NOT_FOUND;

    log({ method: req.method, path: url.pathname, status, ...(!reply && { unknown: true }) });

    if (text === undefined) sendJson(res, status, body);
    else res.writeHead(status, { 'Content-Type': 'application/vnd.github.raw+json' }).end(text);
  }

  // ---- Git over HTTP ----

  // NOTE: git's own server program speaks CGI: headers, an empty line, then the body
  async function answerGit(req, res, url, [, repository, service]) {
    const isKnown = tokens.has(passwordOf(req));

    log({ method: req.method, path: url.pathname, status: isKnown ? 200 : 401 });

    if (!isKnown) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="GitHub"' }).end();

      return;
    }

    const child = spawn('git', ['http-backend'], {
      env: {
        PATH: process.env.PATH,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: '1',
        PATH_INFO: `/${repository}.git/${service}`,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers['content-type'] ?? '',
        HTTP_CONTENT_ENCODING: req.headers['content-encoding'] ?? '',
        GIT_PROTOCOL: req.headers['git-protocol'] ?? '',
        // NOTE: git takes a push only from someone who signed in
        REMOTE_USER: BOT,
      },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const chunks = [];

    child.stdout.on('data', (chunk) => chunks.push(chunk));

    const closed = new Promise((resolve, reject) => child.on('error', reject).on('close', resolve));

    await pipeline(req, child.stdin);
    await closed;

    const output = Buffer.concat(chunks);
    const end = output.indexOf('\r\n\r\n');
    const headers = output
      .subarray(0, end)
      .toString()
      .split('\r\n')
      .map((line) => line.split(/: (.*)/));
    const { Status: status = '200', ...sent } = Object.fromEntries(headers);

    if (service === 'git-receive-pack') {
      for (const pull of pulls.filter((one) => one.repository === repository && one.state === 'open')) await readHead(pull);
    }

    res.writeHead(parseInt(status, 10), sent).end(output.subarray(end + 4));
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'https://github.com');
    const match = url.pathname.match(GIT_PATH);

    if (match) await answerGit(req, res, url, match);
    else await answerApi(req, res, url);
  }

  repositories.forEach(seed);

  return { handle, root };
}

if (import.meta.main) {
  const { APP_ID, APP_PUBLIC_KEY, REPOSITORY } = process.env;
  const { handle } = createGitHub({ appId: APP_ID, publicKey: readFileSync(APP_PUBLIC_KEY), repositories: [REPOSITORY], log: logLine });

  serveTls(handle);
}
