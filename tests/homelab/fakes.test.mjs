// The two fakes of the end-to-end test, with plain git and HTTP, and the scripted agent's commands.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { createServer as createTlsServer } from 'https';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createSign, generateKeyPairSync } from 'crypto';
import { commandsFor, createModel } from './fakes/model.mjs';
import { execFile, execFileSync } from 'child_process';
import { createGitHub } from './fakes/github.mjs';
import { serveLocally } from './fakes/server.mjs';
import assert from 'assert/strict';
import { promisify } from 'util';
import { tmpdir } from 'os';
import { join } from 'path';

const run = promisify(execFile);
const REPOSITORY = 'forge-e2e/hello';

describe('the fake GitHub', () => {
  const APP_ID = '123456';
  const BRANCH = 'agent/a-ticket';
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const { privateKey: otherKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

  let github;
  let server;
  let dir;
  let url;
  let log;
  let token;

  function jwt(key = privateKey, appId = APP_ID) {
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iss: appId, exp: Math.floor(Date.now() / 1_000) + 60 })}`;
    const signature = createSign('RSA-SHA256').update(unsigned).sign(key, 'base64url');

    return `${unsigned}.${signature}`;
  }

  async function call(method, path, body, bearer = token) {
    const res = await fetch(`${url}${path}`, { method, headers: { Authorization: `Bearer ${bearer}` }, body: body && JSON.stringify(body) });
    const text = await res.text();
    const parsed = text ? JSON.parse(text) : undefined;

    return { status: res.status, body: parsed };
  }

  // NOTE: with a home of its own, so no setting of this machine takes part
  async function git(...args) {
    const { stdout } = await run('git', args, {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' },
    });

    return stdout.trim();
  }

  const remote = (password) => `${url.replace('http://', `http://x-access-token:${password}@`)}/${REPOSITORY}.git`;

  async function pushFile(name) {
    writeFileSync(join(dir, 'hello', name), 'Hello\n');
    await git('-C', 'hello', 'add', name);
    await git('-C', 'hello', 'commit', '--quiet', '-m', `feat: add ${name}`);
    await git('-C', 'hello', 'push', '--quiet', 'origin', `HEAD:${BRANCH}`);

    const sha = await git('-C', 'hello', 'rev-parse', 'HEAD');

    return sha;
  }

  async function openDraft() {
    await git('clone', '--quiet', remote(token), 'hello');

    const sha = await pushFile('hello.txt');
    const { status, body } = await call('POST', `/repos/${REPOSITORY}/pulls`, { title: 'feat: hello', head: BRANCH, base: 'main', draft: true });

    assert.equal(status, 201);

    return { sha, pull: body };
  }

  async function ask(query, variables) {
    const { body } = await call('POST', '/graphql', { query, variables });

    return body;
  }

  beforeEach(async () => {
    log = [];
    dir = mkdtempSync(join(tmpdir(), 'fakes-'));
    github = createGitHub({ appId: APP_ID, publicKey: publicKey.export({ type: 'spki', format: 'pem' }), repositories: [REPOSITORY], log: (entry) => log.push(entry) });
    server = await serveLocally(github.handle, (entry) => log.push(entry));
    url = `http://127.0.0.1:${server.address().port}`;
    await git('config', '--global', 'user.name', 'test');
    await git('config', '--global', 'user.email', 'test@example.com');

    const { body } = await call('POST', '/app/installations/7/access_tokens', { repositories: ['hello'], permissions: { contents: 'write' } }, jwt());

    token = body.token;
  });

  afterEach(() => {
    server.close();
    server.closeAllConnections();
    for (const path of [dir, github.root]) rmSync(path, { recursive: true, force: true });
  });

  it('takes a change from clone to squash merge', async () => {
    const { sha, pull } = await openDraft();

    assert.deepEqual([pull.number, pull.draft, pull.head.sha, pull.html_url], [1, true, sha, `https://github.com/${REPOSITORY}/pull/1`]);

    const listed = await call('GET', `/repos/${REPOSITORY}/pulls?head=${encodeURIComponent(`forge-e2e:${BRANCH}`)}&state=all&per_page=100`);

    assert.deepEqual(listed, { status: 200, body: [pull] });

    const review = await call('POST', `/repos/${REPOSITORY}/pulls/1/reviews`, { event: 'COMMENT', body: 'Fine.' });
    const reviews = await call('GET', `/repos/${REPOSITORY}/pulls/1/reviews?per_page=100&page=1`);

    assert.equal(review.body.user.login, 'forge-e2e[bot]');
    assert.deepEqual(reviews.body, [review.body]);

    const asDraft = await call('PUT', `/repos/${REPOSITORY}/pulls/1/merge`, { merge_method: 'squash', commit_title: 'feat: hello (#1)', sha });

    assert.equal(asDraft.status, 405);

    await ask('mutation ($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { clientMutationId } }', { id: pull.node_id });

    const merged = await call('PUT', `/repos/${REPOSITORY}/pulls/1/merge`, { merge_method: 'squash', commit_title: 'feat: hello (#1)', sha });
    const after = await call('GET', `/repos/${REPOSITORY}/pulls/1`);

    assert.equal(merged.status, 200);
    assert.deepEqual([after.body.state, after.body.merged, after.body.head.sha], ['closed', true, sha]);

    await git('-C', 'hello', 'fetch', '--quiet', 'origin', 'main', 'pull/1/head');

    assert.equal(await git('-C', 'hello', 'log', '--format=%s', 'origin/main'), 'feat: hello (#1)\nchore: start');
    assert.equal(await git('-C', 'hello', 'show', 'origin/main:hello.txt'), 'Hello');
  });

  it('refuses to merge a commit that is no longer the head', async () => {
    const { sha, pull } = await openDraft();

    await ask('mutation { markPullRequestReadyForReview }', { id: pull.node_id });

    const newer = await pushFile('more.txt');
    const { body } = await call('GET', `/repos/${REPOSITORY}/pulls/1`);
    const merge = await call('PUT', `/repos/${REPOSITORY}/pulls/1/merge`, { sha });

    assert.equal(body.head.sha, newer);
    assert.equal(merge.status, 409);
    await git('-C', 'hello', 'fetch', '--quiet', 'origin', 'main');
    assert.equal(await git('-C', 'hello', 'log', '--format=%s', 'origin/main'), 'chore: start');
  });

  it("answers forge's queries for checks and reviews", async () => {
    const { sha } = await openDraft();
    const variables = { owner: 'forge-e2e', name: 'hello', number: 1 };
    const checks = await ask('query { statusCheckRollup }', variables);
    const reviews = await ask('query { latestOpinionatedReviews }', variables);
    const { state, isDraft, commits } = checks.data.repository.pullRequest;
    const [{ commit }] = commits.nodes;

    assert.deepEqual([state, isDraft, commit.oid], ['OPEN', true, sha]);
    assert.deepEqual(
      commit.statusCheckRollup.contexts.nodes.map(({ status, conclusion }) => [status, conclusion]),
      [['COMPLETED', 'SUCCESS']],
    );
    assert.deepEqual(reviews.data.repository.pullRequest, {
      state: 'OPEN',
      headRefOid: sha,
      baseRefName: 'main',
      mergeable: 'MERGEABLE',
      latestOpinionatedReviews: { nodes: [] },
      reviews: { nodes: [] },
    });
  });

  it('gives a file as it is, and 404 for one that is not there', async () => {
    const res = await fetch(`${url}/repos/${REPOSITORY}/contents/README.md?ref=main`, { headers: { Authorization: `Bearer ${token}` } });
    const missing = await call('GET', `/repos/${REPOSITORY}/contents/none.md?ref=main`);

    assert.equal(await res.text(), `# ${REPOSITORY}`);
    assert.equal(missing.status, 404);
  });

  const refused = [
    { name: 'a token it did not make', path: '/installation/repositories', bearer: () => 'ghs_other' },
    { name: 'a JWT of another key', path: '/app', bearer: () => jwt(otherKey) },
    { name: 'a JWT of another App', path: '/app', bearer: () => jwt(privateKey, '654321') },
  ];

  for (const { name, path, bearer } of refused) {
    it(`refuses ${name}`, async () => {
      assert.deepEqual(await call('GET', path, undefined, bearer()), { status: 401, body: { message: 'Bad credentials' } });
    });
  }

  it('refuses a clone with a token it did not make, and with one that was revoked', async () => {
    await assert.rejects(git('clone', '--quiet', remote('ghs_other'), 'other'), /Authentication failed/);
    await call('DELETE', '/installation/token');
    await assert.rejects(git('clone', '--quiet', remote(token), 'revoked'), /Authentication failed/);
  });

  it('does not know an organization without the App', async () => {
    assert.equal((await call('GET', '/orgs/forge-e2e/installation', undefined, jwt())).status, 200);
    assert.equal((await call('GET', '/orgs/other/installation', undefined, jwt())).status, 404);
  });

  it('answers 404 to a call it does not know, and logs it', async () => {
    const { status } = await call('GET', '/rate_limit');

    assert.equal(status, 404);
    assert.deepEqual(log.filter(({ unknown }) => unknown), [{ method: 'GET', path: '/rate_limit', status: 404, unknown: true }]);
  });

  it("takes the scripted agent's own commands", async () => {
    const commands = commandsFor(REPOSITORY);
    const key = join(dir, 'tls.key');
    const cert = join(dir, 'tls.crt');

    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=fakes', '-keyout', key, '-out', cert], { stdio: 'ignore' });

    const tls = createTlsServer({ key: readFileSync(key), cert: readFileSync(cert) }, github.handle);

    await new Promise((resolve) => tls.listen(0, '127.0.0.1', resolve));

    // NOTE: the commands name the real addresses, and curl's own settings lead them here
    writeFileSync(join(dir, '.curlrc'), `insecure\nconnect-to = "api.github.com:443:127.0.0.1:${tls.address().port}"\n`);

    const work = join(dir, 'workspace');
    const execute = (command) => run('bash', ['-c', command], { cwd: work, env: { PATH: process.env.PATH, HOME: dir, GH_TOKEN: token, GIT_CONFIG_NOSYSTEM: '1' } });

    try {
      mkdirSync(join(work, '_input'), { recursive: true });
      await execute(commands.plan);

      const plan = JSON.parse(readFileSync(join(work, '_output/plan.json'), 'utf8'));

      assert.deepEqual(plan, { title: 'Say hello', repositories: [REPOSITORY] });

      await git('clone', '--quiet', remote(token), 'workspace/hello');
      await git('-C', 'workspace/hello', 'switch', '--quiet', '--create', BRANCH);
      await execute(commands.build);

      const { body: pull } = await call('GET', `/repos/${REPOSITORY}/pulls/1`);

      assert.deepEqual([pull.draft, pull.head.ref, pull.head.sha], [true, BRANCH, await git('-C', 'workspace/hello', 'rev-parse', 'HEAD')]);

      writeFileSync(join(work, '_input/pull-requests.json'), JSON.stringify([{ repository: REPOSITORY, number: 1 }]));
      await execute(commands.review);

      const { body: reviews } = await call('GET', `/repos/${REPOSITORY}/pulls/1/reviews`);
      const verdicts = JSON.parse(readFileSync(join(work, '_output/review.json'), 'utf8'));

      assert.equal(reviews.length, 1);
      assert.deepEqual(verdicts.reviews.map(({ repo, verdict }) => [repo, verdict]), [[REPOSITORY, 'approve']]);
    } finally {
      tls.close();
      tls.closeAllConnections();
    }
  });
});

describe('the fake model', () => {
  const PLAN_TOKEN = 'sk-ant-oat01-made-up';
  const API_KEY = 'sk-ant-api03-made-up';
  const SHELL = { name: 'mcp__opencode__shell' };

  let server;
  let url;
  let log;

  async function ask(body, headers = { Authorization: `Bearer ${PLAN_TOKEN}` }, path = '/v1/messages?beta=true') {
    const res = await fetch(`${url}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
    const text = await res.text();

    return { status: res.status, text };
  }

  const eventsOf = (text) =>
    text
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => JSON.parse(line.slice(6)));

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
      const events = eventsOf((await ask(request)).text);
      const call = events.find(({ type }) => type === 'content_block_start').content_block;
      const { delta: input } = events.find(({ type }) => type === 'content_block_delta');

      assert.deepEqual([call.type, call.name], ['tool_use', SHELL.name]);
      assert.deepEqual(JSON.parse(input.partial_json), { command: commandsFor(REPOSITORY)[station] });
      assert.equal(events.find(({ type }) => type === 'message_delta').delta.stop_reason, 'tool_use');

      const result = { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: 'ok' }] };
      const last = eventsOf((await ask({ ...request, messages: [question, result] })).text);

      assert.equal(last.find(({ type }) => type === 'content_block_delta').delta.text, 'Done.');
      assert.equal(last.find(({ type }) => type === 'message_delta').delta.stop_reason, 'end_turn');
      assert.deepEqual(
        log.map(({ station: logged, credentials, answer }) => [logged, credentials, answer]),
        [
          [station, ['plan token'], 'tool_use'],
          [station, ['plan token'], 'text'],
        ],
      );
    });
  }

  it('answers a request without tools in text, and as one JSON message when nothing is streamed', async () => {
    const { text } = await ask({ model: 'claude-haiku-5-5', messages: [{ role: 'user', content: 'A title for: _output/plan.json' }] });
    const { content, stop_reason, model } = JSON.parse(text);

    assert.deepEqual([content, stop_reason, model], [[{ type: 'text', text: 'Done.' }], 'end_turn', 'claude-haiku-5-5']);
  });

  it("gives the agent's check of a gateway the answer it counts on", async () => {
    const { status, text } = await ask({}, { 'x-api-key': API_KEY });
    const { type, error } = JSON.parse(text);

    assert.deepEqual([status, type, error.type], [400, 'error', 'invalid_request_error']);
  });

  it('lists its model for the API key', async () => {
    const res = await fetch(`${url}/v1/models`, { headers: { Authorization: `Bearer ${API_KEY}` } });
    const { data } = await res.json();

    assert.deepEqual(data.map(({ id }) => id), ['claude-opus-5-6']);
    assert.deepEqual(log, [{ method: 'GET', path: '/v1/models', credentials: ['api key'], status: 200 }]);
  });

  const refused = [
    { name: 'a request without a credential', headers: {}, status: 401, logged: { credentials: [] } },
    { name: 'an unknown credential', headers: { 'x-api-key': 'sk-other' }, status: 401, logged: { credentials: ['unknown'] } },
    { name: 'a call it does not know', path: '/v1/messages/count_tokens', status: 404, logged: { credentials: ['plan token'], unknown: true } },
  ];

  for (const { name, headers, path, status, logged } of refused) {
    it(`refuses ${name}, and logs it without its value`, async () => {
      const answer = await ask({ messages: [] }, headers, path);

      assert.equal(answer.status, status);
      assert.deepEqual(log, [{ method: 'POST', path: path ?? '/v1/messages', status, ...logged }]);
    });
  }
});
