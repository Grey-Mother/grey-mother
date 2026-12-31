// NOTE: the two fakes of the end-to-end test, with plain git and HTTP, and the scripted agent's commands
import { afterEach, before, beforeEach, describe, it } from 'node:test';
import { commandsFor, createModel } from './fakes/model.mjs';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { createServer as createTlsServer } from 'https';
import { execFile, execFileSync } from 'child_process';
import { INSTALLATION_ID } from './fakes/github.mjs';
import { serveLocally } from './fakes/server.mjs';
import * as Fake from '../utils/fake-github.mjs';
import assert from 'assert/strict';
import { promisify } from 'util';
import { join } from 'path';

describe('the fake GitHub', () => {
  const REFUSED_BY_GIT = /^fatal: Authentication failed for 'http:\/\/127\.0\.0\.1:\d+\/forge-e2e\/hello\.git\/'$/m;
  const PULLS = `/repos/${Fake.REPOSITORY}/pulls`;
  const NOT_FOUND = { status: 404, body: { message: 'Not Found' } };
  const NOT_MERGEABLE = { status: 405, body: { message: 'Pull Request is not mergeable' } };
  const MARK_READY = 'mutation ($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { clientMutationId } }';

  let keys;
  let otherKeys;
  let github;

  const mainLog = async () => {
    await Fake.git(github, '-C', 'hello', 'fetch', '--quiet', 'origin', 'main');

    const log = await Fake.git(github, '-C', 'hello', 'log', '--format=%s', 'origin/main');

    return log;
  };

  function expectedPull({ sha, title = 'feat: hello', body = '' }) {
    const pull = {
      number: 1,
      node_id: `PR_${Fake.REPOSITORY}#1`,
      html_url: `https://github.com/${Fake.REPOSITORY}/pull/1`,
      title,
      body,
      draft: true,
      state: 'open',
      merged: false,
      merged_at: null,
      merged_by: null,
      user: { login: 'forge-e2e[bot]' },
      head: { ref: Fake.BRANCH, sha, repo: { full_name: Fake.REPOSITORY } },
      base: { ref: 'main', repo: { full_name: Fake.REPOSITORY } },
    };

    return pull;
  }

  function expectedReview({ sha, submitted_at, body }) {
    const review = {
      id: 1,
      user: { login: 'forge-e2e[bot]' },
      body,
      state: 'COMMENTED',
      commit_id: sha,
      submitted_at,
      html_url: `https://github.com/${Fake.REPOSITORY}/pull/1#pullrequestreview-1`,
    };

    return review;
  }

  function expectedCommit(sha) {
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

    return commit;
  }

  before(() => {
    keys = Fake.createKeys();
    otherKeys = Fake.createKeys();
  });

  beforeEach(async () => {
    github = await Fake.startGitHub(keys);
  });

  afterEach(() => Fake.stopGitHub(github));

  it('opens a draft pull request, finds it by its branch, and takes a change of it', async () => {
    const { sha, status, pull } = await Fake.openDraft(github);
    const head = encodeURIComponent(`forge-e2e:${Fake.BRANCH}`);
    const listed = await Fake.call(github, 'GET', `${PULLS}?head=${head}&state=all&per_page=100`);
    const expected = expectedPull({ sha });

    assert.deepEqual({ status, body: pull }, { status: 201, body: expected });
    assert.deepEqual(listed, { status: 200, body: [pull] });

    const changed = await Fake.call(github, 'PATCH', `${PULLS}/1`, { state: 'closed' });
    const open = await Fake.call(github, 'GET', PULLS);

    assert.deepEqual(changed, { status: 200, body: { ...pull, state: 'closed' } });
    assert.deepEqual(open, { status: 200, body: [] });
  });

  it('refuses a pull request of a branch that was not pushed', async () => {
    const answer = await Fake.call(github, 'POST', PULLS, { title: 'feat: hello', head: 'none', base: 'main' });

    assert.deepEqual(answer, { status: 422, body: { message: 'Validation Failed: no branch none' } });
  });

  it('keeps the reviews of a pull request', async () => {
    const { sha } = await Fake.openDraft(github);
    const review = await Fake.call(github, 'POST', `${PULLS}/1/reviews`, { event: 'COMMENT', body: 'Fine.' });
    const reviews = await Fake.call(github, 'GET', `${PULLS}/1/reviews?per_page=100&page=1`);
    const { submitted_at } = review.body;
    const submitted = Date.parse(submitted_at);
    const expected = expectedReview({ sha, submitted_at, body: 'Fine.' });

    assert.ok(submitted);
    assert.deepEqual(review, { status: 200, body: expected });
    assert.deepEqual(reviews, { status: 200, body: [review.body] });
  });

  it('squash merges a pull request that is no draft, once', async () => {
    const { sha, pull } = await Fake.openDraft(github);
    const request = { merge_method: 'squash', commit_title: 'feat: hello (#1)', sha };
    const asDraft = await Fake.call(github, 'PUT', `${PULLS}/1/merge`, request);

    assert.deepEqual(asDraft, NOT_MERGEABLE);

    const ready = await Fake.ask(github, MARK_READY, { id: pull.node_id });
    const merged = await Fake.call(github, 'PUT', `${PULLS}/1/merge`, request);
    const again = await Fake.call(github, 'PUT', `${PULLS}/1/merge`, request);
    const after = await Fake.call(github, 'GET', `${PULLS}/1`);
    const { merged_at } = after.body;
    const mergedTime = Date.parse(merged_at);
    const log = await mainLog();
    const file = await Fake.git(github, '-C', 'hello', 'show', 'origin/main:hello.txt');
    const commit = await Fake.git(github, '-C', 'hello', 'rev-parse', 'origin/main');

    assert.deepEqual(ready, { status: 200, body: { data: { markPullRequestReadyForReview: { clientMutationId: null } } } });
    assert.deepEqual(merged, { status: 200, body: { sha: commit, merged: true, message: 'Pull Request successfully merged' } });
    assert.deepEqual(again, NOT_MERGEABLE);
    assert.ok(mergedTime);
    assert.deepEqual(after, {
      status: 200,
      body: { ...pull, draft: false, state: 'closed', merged: true, merged_at, merged_by: { login: 'forge-e2e[bot]' } },
    });

    assert.deepEqual([log, file], ['feat: hello (#1)\nchore: start', 'Hello']);
    await Fake.git(github, '-C', 'hello', 'fetch', '--quiet', 'origin', 'pull/1/head');
  });

  it('refuses to merge a commit that is no longer the head', async () => {
    const { sha, pull } = await Fake.openDraft(github);

    await Fake.ask(github, MARK_READY, { id: pull.node_id });

    const newer = await Fake.pushFile(github, 'more.txt');
    const after = await Fake.call(github, 'GET', `${PULLS}/1`);
    const merge = await Fake.call(github, 'PUT', `${PULLS}/1/merge`, { sha });
    const log = await mainLog();

    assert.deepEqual(after, { status: 200, body: { ...pull, draft: false, head: { ...pull.head, sha: newer } } });
    assert.deepEqual(merge, { status: 409, body: { message: 'Head branch was modified. Review and try the merge again.' } });
    assert.equal(log, 'chore: start');
  });

  it("answers forge's queries for checks and reviews", async () => {
    const { sha } = await Fake.openDraft(github);
    const variables = { owner: 'forge-e2e', name: 'hello', number: 1 };
    const checks = await Fake.ask(github, 'query { statusCheckRollup }', variables);
    const reviews = await Fake.ask(github, 'query { latestOpinionatedReviews }', variables);
    const commit = expectedCommit(sha);
    const withChecks = { state: 'OPEN', isDraft: true, commits: { nodes: [{ commit }] } };
    const withReviews = {
      state: 'OPEN',
      headRefOid: sha,
      baseRefName: 'main',
      mergeable: 'MERGEABLE',
      latestOpinionatedReviews: { nodes: [] },
      reviews: { nodes: [] },
    };

    assert.deepEqual(checks, { status: 200, body: { data: { repository: { pullRequest: withChecks } } } });
    assert.deepEqual(reviews, { status: 200, body: { data: { repository: { pullRequest: withReviews } } } });
  });

  it('gives a file as it is, and 404 for one that is not there', async () => {
    const res = await fetch(`${github.url}/repos/${Fake.REPOSITORY}/contents/README.md?ref=main`, { headers: { Authorization: `Bearer ${github.token}` } });
    const text = await res.text();
    const missing = await Fake.call(github, 'GET', `/repos/${Fake.REPOSITORY}/contents/none.md?ref=main`);

    assert.deepEqual([res.status, text], [200, `# ${Fake.REPOSITORY}`]);
    assert.deepEqual(missing, NOT_FOUND);
  });

  it('lists its one repository, which has no releases', async () => {
    const listed = await Fake.call(github, 'GET', '/installation/repositories');
    const [{ pushed_at }] = listed.body.repositories;
    const pushed = Date.parse(pushed_at);
    const releases = await Fake.call(github, 'GET', `/repos/${Fake.REPOSITORY}/releases`);

    const repository = {
      full_name: Fake.REPOSITORY,
      description: 'Made for the end-to-end test',
      language: null,
      topics: [],
      default_branch: 'main',
      archived: false,
      pushed_at,
    };

    assert.ok(pushed);
    assert.deepEqual(listed, { status: 200, body: { total_count: 1, repositories: [repository] } });

    assert.deepEqual(releases, { status: 200, body: [] });
  });

  const refused = [
    { name: 'a token it did not make', path: '/installation/repositories', bearer: () => 'ghs_other' },
    { name: 'a JWT of another key', path: '/app', bearer: () => Fake.createJwt(otherKeys.privateKey) },
    { name: 'a JWT of another App', path: '/app', bearer: () => Fake.createJwt(keys.privateKey, '654321') },
  ];

  for (const { name, path, bearer } of refused) {
    it(`refuses ${name}`, async () => {
      const credential = bearer();
      const answer = await Fake.call(github, 'GET', path, undefined, credential);

      assert.deepEqual(answer, { status: 401, body: { message: 'Bad credentials' } });
    });
  }

  it('refuses a clone with a token it did not make, and with one that was revoked', async () => {
    const own = Fake.remote(github);
    const other = Fake.remote(github, 'ghs_other');

    await assert.rejects(() => Fake.git(github, 'clone', '--quiet', other, 'other'), REFUSED_BY_GIT);

    const revoked = await Fake.call(github, 'DELETE', '/installation/token');

    assert.deepEqual(revoked, { status: 204, body: undefined });
    await assert.rejects(() => Fake.git(github, 'clone', '--quiet', own, 'revoked'), REFUSED_BY_GIT);
  });

  it('knows only the organization that has the App', async () => {
    const jwt = Fake.createJwt(keys.privateKey);
    const own = await Fake.call(github, 'GET', '/orgs/forge-e2e/installation', undefined, jwt);
    const other = await Fake.call(github, 'GET', '/orgs/other/installation', undefined, jwt);

    assert.deepEqual([own, other], [{ status: 200, body: { id: INSTALLATION_ID } }, NOT_FOUND]);
  });

  it('answers 404 to a call it does not know, and logs it', async () => {
    const answer = await Fake.call(github, 'GET', '/rate_limit');
    const logged = github.log.filter(({ unknown }) => unknown);

    assert.deepEqual(answer, NOT_FOUND);
    assert.deepEqual(logged, [{ method: 'GET', path: '/rate_limit', status: 404, unknown: true }]);
  });

  describe("with the scripted agent's own commands", () => {
    const run = promisify(execFile);
    const commands = commandsFor(Fake.REPOSITORY);

    let tls;
    let work;

    function output(name) {
      const path = join(work, '_output', name);
      const text = readFileSync(path, 'utf8');
      const result = JSON.parse(text);

      return result;
    }

    async function execute(command) {
      const env = { PATH: process.env.PATH, HOME: github.dir, GH_TOKEN: github.token, GIT_CONFIG_NOSYSTEM: '1' };

      await run('bash', ['-c', command], { cwd: work, env });
    }

    // NOTE: the commands name the real addresses, and curl's own settings lead them to this server
    beforeEach(async () => {
      const key = join(github.dir, 'tls.key');
      const cert = join(github.dir, 'tls.crt');

      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=fakes', '-keyout', key, '-out', cert], { stdio: 'ignore' });

      const options = { key: readFileSync(key), cert: readFileSync(cert) };

      tls = createTlsServer(options, github.handle);
      await new Promise((resolve) => tls.listen(0, '127.0.0.1', resolve));

      const { port } = tls.address();

      writeFileSync(`${github.dir}/.curlrc`, `insecure\nconnect-to = "api.github.com:443:127.0.0.1:${port}"\n`);
      work = join(github.dir, 'workspace');
      mkdirSync(`${work}/_input`, { recursive: true });
    });

    afterEach(() => {
      tls.close();
      tls.closeAllConnections();
    });

    it('plans', async () => {
      await execute(commands.plan);

      const plan = output('plan.json');

      assert.deepEqual(plan, { title: 'Say hello', repositories: [Fake.REPOSITORY] });
    });

    it('builds, then reviews the pull request that made', async () => {
      const address = Fake.remote(github);

      await Fake.git(github, 'clone', '--quiet', address, 'workspace/hello');
      await Fake.git(github, '-C', 'workspace/hello', 'switch', '--quiet', '--create', Fake.BRANCH);
      await execute(commands.build);

      const pull = await Fake.call(github, 'GET', `${PULLS}/1`);
      const sha = await Fake.git(github, '-C', 'workspace/hello', 'rev-parse', 'HEAD');
      const expected = expectedPull({ sha, title: 'feat: say hello', body: 'Adds hello.txt.' });
      const input = JSON.stringify([{ repository: Fake.REPOSITORY, number: 1 }]);

      assert.deepEqual(pull, { status: 200, body: expected });
      writeFileSync(`${work}/_input/pull-requests.json`, input);
      await execute(commands.review);

      const reviews = await Fake.call(github, 'GET', `${PULLS}/1/reviews`);
      const [{ submitted_at }] = reviews.body;
      const verdicts = output('review.json');
      const review = expectedReview({ sha, submitted_at, body: 'hello.txt is there. Nothing to fix.' });

      assert.deepEqual(reviews, { status: 200, body: [review] });
      assert.deepEqual(verdicts, { reviews: [{ repo: Fake.REPOSITORY, verdict: 'approve', summary: 'It adds the file the plan asks for.' }] });
    });
  });
});

describe('the fake model', () => {
  const REPOSITORY = 'forge-e2e/hello';
  const PLAN_TOKEN = 'sk-ant-oat01-made-up';
  const API_KEY = 'sk-ant-api03-made-up';
  const SHELL = { name: 'mcp__opencode__shell' };
  const REFUSED = { type: 'error', error: { type: 'authentication_error', message: 'invalid credentials' } };
  const DATA = 'data: ';
  const UNKNOWN = { type: 'error', error: { type: 'not_found_error', message: 'Not found' } };

  let server;
  let url;
  let log;

  async function ask(request, headers = { Authorization: `Bearer ${PLAN_TOKEN}` }, path = '/v1/messages?beta=true') {
    const body = JSON.stringify(request);
    const res = await fetch(`${url}${path}`, { method: 'POST', headers, body });
    const text = await res.text();

    return { status: res.status, text };
  }

  async function askForModels(headers) {
    const res = await fetch(`${url}/v1/models`, { headers });
    const body = await res.json();

    return { status: res.status, body };
  }

  const isBlockStart = ({ type }) => type === 'content_block_start';
  const isBlockDelta = ({ type }) => type === 'content_block_delta';
  const isMessageDelta = ({ type }) => type === 'message_delta';

  function parseEvent(line) {
    const json = line.slice(DATA.length);
    const event = JSON.parse(json);

    return event;
  }

  // NOTE: the content and the end of a streamed message, without its random ids
  function readStream({ status, text }) {
    const events = text.split('\n').filter((line) => line.startsWith(DATA)).map(parseEvent);
    const { content_block: block } = events.find(isBlockStart);
    const { delta } = events.find(isBlockDelta);
    const { delta: end } = events.find(isMessageDelta);

    return { status, block, delta, stop_reason: end.stop_reason };
  }

  beforeEach(async () => {
    log = [];

    const { handle } = createModel({ planToken: PLAN_TOKEN, apiKey: API_KEY, repository: REPOSITORY, log: (entry) => log.push(entry) });

    server = await serveLocally(handle, (entry) => log.push(entry));
    url = `http://127.0.0.1:${server.address().port}`;
  });

  afterEach(() => {
    server.close();
    server.closeAllConnections();
  });

  const stations = [
    { station: 'plan', prompt: 'Write your result to _output/plan.md and _output/plan.json' },
    { station: 'build', prompt: 'only then open a DRAFT pull request' },
    { station: 'review', prompt: 'Write your verdicts to _output/review.json' },
  ];

  for (const { station, prompt } of stations) {
    it(`asks for one shell command in the ${station} station, then ends`, async () => {
      const question = { role: 'user', content: prompt };
      const request = { model: 'claude-opus-5-6', stream: true, tools: [{ name: 'read' }, SHELL], messages: [question] };
      const { [station]: command } = commandsFor(REPOSITORY);
      const partial_json = JSON.stringify({ command });
      const firstAnswer = await ask(request);
      const first = readStream(firstAnswer);
      const { id } = first.block;
      const result = { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] };
      const lastAnswer = await ask({ ...request, messages: [question, result] });
      const last = readStream(lastAnswer);
      const logged = log.map(({ station: at, credentials, answer }) => [at, credentials, answer]);

      assert.deepEqual(first, {
        status: 200,
        block: { type: 'tool_use', id, name: SHELL.name, input: {} },
        delta: { type: 'input_json_delta', partial_json },
        stop_reason: 'tool_use',
      });

      assert.deepEqual(last, { status: 200, block: { type: 'text', text: '' }, delta: { type: 'text_delta', text: 'Done.' }, stop_reason: 'end_turn' });
      assert.deepEqual(logged, [
        [station, ['plan token'], 'tool_use'],
        [station, ['plan token'], 'text'],
      ]);
    });
  }

  it('answers a request without tools in text, and as one JSON message when nothing is streamed', async () => {
    const { status, text } = await ask({ model: 'claude-haiku-5-5', messages: [{ role: 'user', content: 'A title for: _output/plan.json' }] });
    const body = JSON.parse(text);
    const message = {
      id: body.id,
      type: 'message',
      role: 'assistant',
      model: 'claude-haiku-5-5',
      content: [{ type: 'text', text: 'Done.' }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5 },
    };

    assert.match(body.id, /^msg_[0-9a-f]{32}$/);
    assert.deepEqual({ status, body }, { status: 200, body: message });
  });

  it("gives the agent's check of a gateway the answer it counts on", async () => {
    const { status, text } = await ask({}, { 'x-api-key': API_KEY });
    const body = JSON.parse(text);

    assert.deepEqual({ status, body }, { status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'messages: Field required' } } });
  });

  it('lists its model for the API key', async () => {
    const answer = await askForModels({ 'x-api-key': API_KEY });
    const model = { type: 'model', id: 'claude-opus-5-6', display_name: 'Claude Opus 5.6', created_at: '2026-01-01T00:00:00Z' };

    assert.deepEqual(answer, { status: 200, body: { data: [model], has_more: false } });
    assert.deepEqual(log, [{ method: 'GET', path: '/v1/models', credentials: ['api key'], status: 200 }]);
  });

  it('does not list its model for an API key sent as a plan token', async () => {
    const answer = await askForModels({ Authorization: `Bearer ${API_KEY}` });

    assert.deepEqual(answer, { status: 401, body: REFUSED });
    assert.deepEqual(log, [{ method: 'GET', path: '/v1/models', credentials: ['unknown'], status: 401 }]);
  });

  const refused = [
    { name: 'a request without a credential', headers: {}, status: 401, body: REFUSED, logged: { credentials: [] } },
    { name: 'an unknown credential', headers: { 'x-api-key': 'sk-other' }, status: 401, body: REFUSED, logged: { credentials: ['unknown'] } },
    { name: 'the plan token as an API key', headers: { 'x-api-key': PLAN_TOKEN }, status: 401, body: REFUSED, logged: { credentials: ['unknown'] } },
    { name: 'the API key as a plan token', headers: { Authorization: `Bearer ${API_KEY}` }, status: 401, body: REFUSED, logged: { credentials: ['unknown'] } },
    { name: 'a call it does not know', path: '/v1/messages/count_tokens', status: 404, body: UNKNOWN, logged: { credentials: ['plan token'], unknown: true } },
  ];

  for (const { name, headers, path, status, body, logged } of refused) {
    it(`refuses ${name}, and logs it without its value`, async () => {
      const answer = await ask({ messages: [] }, headers, path);
      const refusal = JSON.parse(answer.text);

      assert.deepEqual({ status: answer.status, body: refusal }, { status, body });
      assert.deepEqual(log, [{ method: 'POST', path: path ?? '/v1/messages', status, ...logged }]);
    });
  }
});
