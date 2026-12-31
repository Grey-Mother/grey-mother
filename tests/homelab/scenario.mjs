// The two scenarios of run.sh, which starts the bundle, sets the variables and runs this in the
// bundle's folder. A person's part goes through the UI's address, the machine's through Docker.
//   node scenario.mjs plan      a ticket from plan to merge, with only the token of a Claude plan
//   node scenario.mjs api-key   a second ticket up to its plan, paid with an API key
import { ROLES, differences, namesInTemplate, ownNames } from './env-names.mjs';
import { execFileSync, spawn } from 'child_process';
import { createWriteStream, readFileSync } from 'fs';
import { createInterface } from 'readline';
import { setTimeout } from 'timers/promises';
import { randomUUID } from 'crypto';
import assert from 'assert/strict';
import { join } from 'path';

const { E2E_LOGS, E2E_WORK, E2E_PLAN_TOKEN, E2E_REPOSITORY } = process.env;
const API = 'http://127.0.0.1:8080/api/v1';
const CREDENTIAL = '/users/me/ai-credentials/claude';
const AGENTS = 'label=forge.owner=forge';
const POLL_MS = 2_000;
const START_MS = 180_000;
const RUN_MS = 480_000;
const CLEANUP_MS = 60_000;
// Three times what the controller waits between two questions for work.
const NO_AGENT_MS = 15_000;
const ENDED_BADLY = ['failed', 'incomplete', 'cancelled', 'rolled_back'];

// The ticket the scenario is at, for the report of a failure.
let ticketId;

const say = (text) => console.log(`  ${text}`);

// ---- Docker ----

function docker(...args) {
  const output = execFileSync('docker', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const text = output.trim();

  return text;
}

const compose = (...args) => docker('compose', ...args);

function agentContainers() {
  const ids = docker('ps', '--all', '--quiet', '--filter', AGENTS).split('\n').filter(Boolean);

  return ids;
}

/** The requests the fake model got, without its other output. */
function modelCalls() {
  const lines = compose('logs', '--no-color', '--no-log-prefix', 'model').split('\n');
  const calls = lines.filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));

  return calls;
}

/** Notes every container of a run as Docker makes it, since the controller removes it after the run. */
function watchAgents() {
  const seen = [];
  const events = spawn(
    'docker',
    ['events', '--since', String(Math.floor(Date.now() / 1_000)), '--filter', AGENTS, '--filter', 'event=create', '--filter', 'event=start', '--format', '{{json .}}'],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );

  createInterface({ input: events.stdout }).on('line', (line) => {
    const { Action: action, Actor: actor } = JSON.parse(line);
    const { name, 'forge.role': role, 'forge.run-id': runId } = actor.Attributes;

    if (!ROLES.includes(role)) return;

    if (action === 'start') {
      const log = createWriteStream(join(E2E_LOGS, `${name}.log`));
      const { stdout, stderr } = spawn('docker', ['logs', '--follow', actor.ID]);

      stdout.pipe(log, { end: false });
      stderr.pipe(log, { end: false });

      return;
    }

    const [{ Config: config, Mounts: mounts, Image: image }] = JSON.parse(docker('inspect', actor.ID));
    const [{ Config: imageConfig }] = JSON.parse(docker('image', 'inspect', image));

    seen.push({ id: actor.ID, name, role, runId, names: ownNames(config.Env, imageConfig.Env), mounts });
  });

  return seen;
}

// ---- Forge, through the UI ----

async function call(method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': randomUUID() },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();

  if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}: ${text}`);

  const answer = text ? JSON.parse(text) : undefined;

  return answer;
}

async function waitFor(what, limitMs, check) {
  const end = Date.now() + limitMs;

  while (Date.now() < end) {
    const found = await check();

    if (found) return found;

    await setTimeout(POLL_MS);
  }

  throw new Error(`Waited ${limitMs / 1_000} seconds for ${what}`);
}

async function waitForForge() {
  let last;

  try {
    const models = await waitFor('Forge', START_MS, async () => {
      try {
        const answer = await call('GET', '/models');

        return answer;
      } catch (err) {
        last = err;

        return undefined;
      }
    });

    return models;
  } catch (err) {
    throw new Error(err.message, { cause: last });
  }
}

/** The ticket, or an error as soon as it or one of its runs ended badly. */
async function readTicket() {
  const ticket = await call('GET', `/tickets/${ticketId}`);
  const bad = [ticket, ...ticket.runs].find(({ status }) => ENDED_BADLY.includes(status));

  if (bad) throw new Error(`The ${bad.station} station ended as ${bad.status}`);

  return ticket;
}

async function createTicket(title) {
  const ticket = await call('POST', '/tickets', {
    title,
    description: `Add the file hello.txt to ${E2E_REPOSITORY}.`,
    origin: 'api',
    risk: { level: 'R2' },
    status: 'in_progress',
    dod: ['hello.txt is on main'],
  });

  ticketId = ticket.id;
}

async function waitForGate(kind) {
  const gate = await waitFor(`the gate ${kind}`, RUN_MS, async () => {
    const { gates } = await readTicket();
    const open = gates.find((one) => one.kind === kind && one.status === 'open');

    return open;
  });

  say(`The ticket waits at ${kind}`);

  return gate;
}

const approve = ({ id }) => call('PATCH', `/gates/${id}`, { status: 'approved' });

// ---- Checks ----

/** Docker mode must give the containers the env names the Job template has. */
function checkEnvNames(seen, excused) {
  const required = namesInTemplate(readFileSync(join(E2E_WORK, 'job-required.yaml'), 'utf8'));
  const allowed = namesInTemplate(readFileSync(join(E2E_WORK, 'job-allowed.yaml'), 'utf8'));
  const problems = seen.flatMap(({ name, role, names }) => {
    const found = differences({ names, required: required[role], allowed: allowed[role], excused });

    return found.map((problem) => `${name}: ${problem}`);
  });

  assert.deepEqual(problems, [], 'Docker mode and the Job template have other env names');
}

/** Every run had one container of each role, also the one the controller restarted in. */
function checkContainers(seen, runs) {
  const made = seen.map(({ runId, role }) => `${runId} ${role}`).sort();
  const expected = runs.flatMap(({ id }) => ROLES.map((role) => `${id} ${role}`)).sort();

  assert.deepEqual(made, expected, 'Not exactly one container of each role per run');

  const withSocket = seen.filter(({ mounts }) => mounts.some(({ Source: source = '' }) => source.endsWith('docker.sock')));

  assert.deepEqual(withSocket, [], 'An agent has the Docker socket');
}

/** Every question to the model came with this credential alone, and each station asked. */
function checkCredentials(calls, credential, stations) {
  const questions = calls.filter(({ path }) => path === '/v1/messages');
  const others = questions.filter(({ credentials }) => credentials.length !== 1 || credentials[0] !== credential);
  const asked = stations.filter((station) => questions.some((one) => one.station === station));

  assert.deepEqual(others, [], `A call to the model was not made with the ${credential}`);
  assert.deepEqual(asked, stations, 'A station did not ask the model');
}

// ---- Scenario 1 ----

async function checkNothingStartsWithoutFirewall(seen) {
  compose('stop', 'firewall');

  const restarted = new Date().toISOString();

  compose('restart', 'forge-controller');
  await createTicket('Say hello');
  await waitFor('the controller to wait for the firewall', START_MS, () =>
    compose('logs', '--since', restarted, 'forge-controller').includes('Waiting for the firewall'),
  );
  await setTimeout(NO_AGENT_MS);
  assert.deepEqual([seen, agentContainers()], [[], []], 'An agent was started without the firewall');
  say('No agent starts without the firewall');
  compose('start', 'firewall');
  await waitFor('an agent, with the firewall back', START_MS, () => seen.length > 0);
}

async function restartControllerInBuild(seen) {
  const { id: runId } = await waitFor('the build', RUN_MS, async () => {
    const { runs } = await readTicket();
    const build = runs.find(({ station }) => station === 'build');

    return build;
  });
  // NOTE: the fake model holds its first answer to a build back, so the agent works during the restart
  const { id } = await waitFor("the build's agent", RUN_MS, () => seen.find((one) => one.runId === runId && one.role === 'agent'));

  compose('restart', 'forge-controller');
  assert.ok(docker('ps', '--quiet', '--no-trunc').includes(id), 'The build did not outlast the restart of the controller, so this proved nothing');
  say('The controller restarted during the build');
}

async function waitForMerge() {
  const ticket = await waitFor('the merge', RUN_MS, async () => {
    const current = await readTicket();
    const isDone = current.status === 'done';

    return isDone && current;
  });
  const file = compose('exec', '-T', 'github', 'sh', '-c', `git -C /tmp/fake-github-*/${E2E_REPOSITORY}.git show main:hello.txt`);

  assert.equal(file, 'Hello from Forge');
  say('The ticket is done and its change is on main');

  return ticket;
}

async function planScenario() {
  const seen = watchAgents();
  const { metadata, data } = await waitForForge();

  assert.equal(metadata.source, 'builtin');
  assert.ok(data.length > 0, 'Forge has no built-in models');
  assert.equal(compose('exec', '-T', 'forge-controller', 'id', '-u'), '1000');
  await call('PUT', CREDENTIAL, { token: E2E_PLAN_TOKEN });

  await checkNothingStartsWithoutFirewall(seen);

  const planGate = await waitForGate('plan_approval');

  compose('restart', 'forge');
  await waitForForge();
  say('Forge restarted while the ticket waits');
  await approve(planGate);
  await restartControllerInBuild(seen);

  const reviewGate = await waitForGate('code_review');

  await approve(reviewGate);

  const { runs } = await waitForMerge();

  await waitFor('the agents to be removed', CLEANUP_MS, () => agentContainers().length === 0);
  assert.deepEqual(
    runs.map(({ station, status, paid_by }) => [station, status, paid_by]),
    ['plan', 'build', 'review'].map((station) => [station, 'succeeded', 'plan']),
  );
  checkContainers(seen, runs);
  checkEnvNames(seen, ['LLM_BASE_URL', 'LLM_API_KEY']);
  checkCredentials(modelCalls(), 'plan token', ['plan', 'build', 'review']);
  assert.doesNotMatch(docker('ps', '--all', '--format', '{{.Image}} {{.Names}}'), /kafka|litellm/i);
}

// ---- Scenario 2 ----

async function apiKeyScenario() {
  const seen = watchAgents();
  const { length: earlier } = modelCalls();

  await waitForForge();
  await call('DELETE', CREDENTIAL);

  const { metadata } = await call('GET', '/models');

  assert.deepEqual([metadata.source, metadata.available], ['gateway', true]);
  await createTicket('Say hello again');
  await waitForGate('plan_approval');

  const { runs } = await readTicket();

  assert.deepEqual(
    runs.map(({ station, status, paid_by }) => [station, status, paid_by]),
    [['plan', 'succeeded', 'gateway']],
  );
  checkContainers(seen, runs);
  checkEnvNames(seen, []);
  checkCredentials(modelCalls().slice(earlier), 'api key', ['plan']);
}

// ---- Start ----

async function report(err) {
  console.error(err);

  if (!ticketId) return;

  const ticket = await call('GET', `/tickets/${ticketId}`);
  const last = ticket.runs.at(-1);

  console.error('The ticket:', JSON.stringify(ticket, null, 2));

  if (last) console.error('Its last run:', JSON.stringify(await call('GET', `/tickets/${ticketId}/runs/${last.id}`), null, 2));
}

const scenarios = { plan: planScenario, 'api-key': apiKeyScenario };

try {
  await scenarios[process.argv[2]]();
  say('Passed');
  process.exit(0);
} catch (err) {
  await report(err).catch((other) => console.error('Could not read the ticket:', other));
  process.exit(1);
}
