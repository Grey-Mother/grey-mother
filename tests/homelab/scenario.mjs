// NOTE: run by run.sh in the bundle's folder: `plan` takes a ticket from plan to merge on a Claude plan, `api-key` takes one up to its plan
import { ROLES, differences, namesInTemplate, ownNames } from './env-names.mjs';
import { createWriteStream, readFileSync } from 'fs';
import { execFileSync, spawn } from 'child_process';
import { setTimeout } from 'timers/promises';
import { createInterface } from 'readline';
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
// NOTE: three times what the controller waits between two questions for work
const NO_AGENT_MS = 15_000;
const CALL_MS = 30_000;
const DOCKER_MS = 120_000;
const DOCKER_OUTPUT = 64 * 1024 * 1024;
const STATIONS = ['plan', 'build', 'review'];
const ENDED_BADLY = ['failed', 'incomplete', 'cancelled', 'rolled_back'];

// NOTE: the ticket the scenario is at, which the report of a failure shows too
let ticketId;
// NOTE: the first thing that went wrong in watchAgents, which works between the steps; waitFor throws it
let watchError;

const say = (text) => console.log(`  ${text}`);
const isStart = (action) => action === 'start';
const isOpen = ({ status }) => status === 'open';
const isDone = ({ status }) => status === 'done';
const isBuild = ({ station }) => station === 'build';
const isAgent = ({ role }) => role === 'agent';
const isQuestion = ({ path }) => path === '/v1/messages';
const isEmpty = ({ length }) => length === 0;
const isAlone = ({ length }) => length === 1;

function docker(...args) {
  const output = execFileSync('docker', args, { encoding: 'utf8', maxBuffer: DOCKER_OUTPUT, timeout: DOCKER_MS });
  const text = output.trim();

  return text;
}

const compose = (...args) => docker('compose', ...args);

function agentContainers() {
  const ids = docker('ps', '--all', '--quiet', '--filter', AGENTS).split('\n').filter(Boolean);

  return ids;
}

function modelCalls() {
  const lines = compose('logs', '--no-color', '--no-log-prefix', 'model').split('\n');
  const calls = lines.filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));

  return calls;
}

function keepLog(id, name) {
  const file = join(E2E_LOGS, `${name}.log`);
  const log = createWriteStream(file);
  const child = spawn('docker', ['logs', '--follow', id]);
  const { stdout, stderr } = child;

  child.on('error', keepError);
  log.on('error', keepError);
  stdout.pipe(log, { end: false });
  stderr.pipe(log, { end: false });
}

function inspect(...args) {
  const output = docker(...args);
  const [found] = JSON.parse(output);

  return found;
}

function keepError(err) {
  watchError ??= err;
}

function readEvent(seen, line) {
  const { Action: action, Actor: actor } = JSON.parse(line);
  const { name, 'forge.role': role, 'forge.run-id': runId } = actor.Attributes;

  if (!ROLES.includes(role)) return;

  if (isStart(action)) {
    keepLog(actor.ID, name);

    return;
  }

  const { Config: config, Mounts: mounts, Image: image } = inspect('inspect', actor.ID);
  const { Config: imageConfig } = inspect('image', 'inspect', image);
  const names = ownNames(config.Env, imageConfig.Env);

  seen.push({ id: actor.ID, name, role, runId, names, mounts });
}

// NOTE: looks at each container as Docker makes it, since the controller removes it after the run
function watchAgents() {
  const seen = [];
  const now = Date.now();
  const seconds = Math.floor(now / 1_000);
  const since = String(seconds);
  const filters = [AGENTS, 'event=create', 'event=start'].flatMap((filter) => ['--filter', filter]);
  const events = spawn('docker', ['events', '--since', since, ...filters, '--format', '{{json .}}'], { stdio: ['ignore', 'pipe', 'inherit'] });

  events.on('error', keepError);
  events.on('close', (code, signal) => {
    const err = new Error(`"docker events" ended early, with ${code ?? signal}`);

    keepError(err);
  });

  // NOTE: it never ends by itself, and holds the caller's stderr open
  process.on('exit', () => events.kill());

  createInterface({ input: events.stdout }).on('line', (line) => {
    try {
      readEvent(seen, line);
    } catch (err) {
      keepError(err);
    }
  });

  return seen;
}

async function call(method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': randomUUID() },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(CALL_MS),
  });

  const text = await res.text();

  if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}: ${text}`);

  const answer = text ? JSON.parse(text) : undefined;

  return answer;
}

async function waitFor(what, limitMs, check) {
  const end = Date.now() + limitMs;

  while (Date.now() < end) {
    if (watchError) throw watchError;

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
    if (watchError) throw watchError;

    throw new Error(err.message, { cause: last });
  }
}

// NOTE: throws as soon as the ticket or one of its runs ended badly, in place of waiting for nothing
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
    const open = gates.find((one) => one.kind === kind && isOpen(one));

    return open;
  });

  say(`The ticket waits at ${kind}`);

  return gate;
}

const approve = ({ id }) => call('PATCH', `/gates/${id}`, { status: 'approved' });

function readTemplate(file) {
  const path = join(E2E_WORK, file);
  const manifest = readFileSync(path, 'utf8');
  const names = namesInTemplate(manifest);

  return names;
}

function checkEnvNames(seen, excused) {
  const required = readTemplate('job-required.yaml');
  const allowed = readTemplate('job-allowed.yaml');
  const problems = seen.flatMap(({ name, role, names }) => {
    const found = differences({ names, required: required[role], allowed: allowed[role], excused });
    const named = found.map((problem) => `${name}: ${problem}`);

    return named;
  });

  assert.deepEqual(problems, [], 'Docker mode and the Job template have other env names');
}

// NOTE: also the run the controller restarted in must have only one container of each role
function checkContainers(seen, runs) {
  const made = seen.map(({ runId, role }) => `${runId} ${role}`).sort();
  const expected = runs.flatMap(({ id }) => ROLES.map((role) => `${id} ${role}`)).sort();

  assert.deepEqual(made, expected, 'Not exactly one container of each role per run');

  const withSocket = seen.filter(({ mounts }) => mounts.some(({ Source: source = '' }) => source.endsWith('docker.sock')));

  assert.deepEqual(withSocket, [], 'An agent has the Docker socket');
}

function checkCredentials(calls, credential, stations) {
  const questions = calls.filter(isQuestion);
  const others = questions.filter(({ credentials }) => !isAlone(credentials) || credentials[0] !== credential);
  const asked = stations.filter((station) => questions.some((one) => one.station === station));

  assert.deepEqual(others, [], `A call to the model was not made with the ${credential}`);
  assert.deepEqual(asked, stations, 'A station did not ask the model');
}

async function checkNothingStartsWithoutFirewall(seen) {
  const stopped = new Date().toISOString();

  compose('stop', 'firewall');
  // NOTE: what a reboot leaves behind; the volume can only be written through Docker
  compose('run', '--rm', '--no-deps', '-T', 'firewall', 'sh', '-c', 'echo an-earlier-boot > /run/forge-firewall/boot-id');
  await waitFor('the controller to stop and wait for the firewall', START_MS, () => {
    const log = compose('logs', '--since', stopped, 'forge-controller');

    const isWaiting = log.includes('Waiting for the firewall');

    return isWaiting;
  });

  await createTicket('Say hello');
  await setTimeout(NO_AGENT_MS);

  const containers = agentContainers();

  assert.deepEqual([seen, containers], [[], []], 'An agent was started without the firewall');
  say('No agent starts without the firewall');
  compose('start', 'firewall');
  await waitFor('an agent, with the firewall back', START_MS, () => !isEmpty(seen));
}

async function restartControllerInBuild(seen) {
  const { id: runId } = await waitFor('the build', RUN_MS, async () => {
    const { runs } = await readTicket();
    const build = runs.find(isBuild);

    return build;
  });

  // NOTE: the fake model holds its first answer to a build back, so the agent works during the restart
  const { id } = await waitFor("the build's agent", RUN_MS, () => seen.find((one) => one.runId === runId && isAgent(one)));

  compose('restart', 'forge-controller');

  const running = docker('ps', '--quiet', '--no-trunc').split('\n');
  const isRunning = running.includes(id);

  assert.ok(isRunning, 'The build did not outlast the restart of the controller, so this proved nothing');
  say('The controller restarted during the build');
}

async function waitForMerge() {
  const ticket = await waitFor('the merge', RUN_MS, async () => {
    const current = await readTicket();
    const merged = isDone(current) && current;

    return merged;
  });

  const file = compose('exec', '-T', 'github', 'sh', '-c', `git -C /tmp/fake-github-*/${E2E_REPOSITORY}.git show main:hello.txt`);

  assert.equal(file, 'Hello from Forge');
  say('The ticket is done and its change is on main');

  return ticket;
}

function checkRuns(runs, stations, paidBy) {
  const ended = runs.map(({ station, status, paid_by }) => [station, status, paid_by]);
  const expected = stations.map((station) => [station, 'succeeded', paidBy]);

  assert.deepEqual(ended, expected);
}

function checkPlanScenario(seen, runs) {
  const calls = modelCalls();
  const containers = docker('ps', '--all', '--format', '{{.Image}} {{.Names}}');

  checkRuns(runs, STATIONS, 'plan');
  checkContainers(seen, runs);
  checkEnvNames(seen, ['LLM_BASE_URL', 'LLM_API_KEY']);
  checkCredentials(calls, 'plan token', STATIONS);
  assert.doesNotMatch(containers, /kafka|litellm/i);
}

async function waitForCleanup() {
  await waitFor('the agents to be removed', CLEANUP_MS, () => {
    const left = agentContainers();
    const isGone = isEmpty(left);

    return isGone;
  });
}

async function planScenario() {
  const seen = watchAgents();
  const { metadata, data } = await waitForForge();
  const user = compose('exec', '-T', 'forge-controller', 'id', '-u');

  assert.equal(metadata.source, 'builtin');
  assert.ok(!isEmpty(data), 'Forge has no built-in models');
  assert.equal(user, '1000');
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

  await waitForCleanup();
  checkPlanScenario(seen, runs);
}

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

  checkRuns(runs, ['plan'], 'gateway');
  checkContainers(seen, runs);
  checkEnvNames(seen, []);

  const calls = modelCalls().slice(earlier);

  checkCredentials(calls, 'api key', ['plan']);
}

async function reportTicket() {
  const ticket = await call('GET', `/tickets/${ticketId}`);
  const last = ticket.runs.at(-1);
  const shownTicket = JSON.stringify(ticket, null, 2);

  console.error('The ticket:', shownTicket);

  if (!last) return;

  const run = await call('GET', `/tickets/${ticketId}/runs/${last.id}`);
  const shownRun = JSON.stringify(run, null, 2);

  console.error('Its last run:', shownRun);
}

const scenarios = { plan: planScenario, 'api-key': apiKeyScenario };

try {
  await scenarios[process.argv[2]]();

  if (watchError) throw watchError;

  say('Passed');
  process.exit(0);
} catch (err) {
  console.error(err);

  try {
    if (ticketId) await reportTicket();
  } catch (other) {
    console.error('Could not read the ticket:', other);
  }

  process.exit(1);
}
