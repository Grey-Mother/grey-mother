// NOTE: api.anthropic.com for the test: one shell command per station, which does its real work, then a last message
import { logLine, readJson, sendJson, serveTls } from './server.mjs';
import { setTimeout } from 'timers/promises';
import { randomUUID } from 'crypto';

const MODEL = 'claude-opus-5-6';
const MAX_LOGGED = 2_000;
const USAGE = { input_tokens: 10, output_tokens: 5 };
const CALLS = ['POST /v1/messages', 'GET /v1/models'];
const MODELS = { data: [{ type: 'model', id: MODEL, display_name: 'Claude Opus 5.6', created_at: '2026-01-01T00:00:00Z' }], has_more: false };
const NO_BODY = { type: 'error', error: { type: 'invalid_request_error', message: 'messages: Field required' } };
const UNAUTHORIZED = { type: 'error', error: { type: 'authentication_error', message: 'invalid credentials' } };
const NOT_FOUND = { type: 'error', error: { type: 'not_found_error', message: 'Not found' } };

// NOTE: text the agent's own prompt has for one station only, whatever the ticket says
const MARKERS = { plan: '_output/plan.json', build: 'DRAFT pull request', review: '_output/review.json' };

// NOTE: they run in the agent's workspace; `repository` is owner/name
export function commandsFor(repository) {
  const name = repository.split('/')[1];
  // NOTE: curl and not gh, which would need far more of GitHub's GraphQL from the fake
  const post = `curl -fsS -X POST -H "Authorization: Bearer $GH_TOKEN" -H 'Content-Type: application/json'`;
  const commands = {
    plan: `set -eu
mkdir -p _output
echo 'Add the file hello.txt with one line of text.' > _output/plan.md
echo '{"title":"Say hello","repositories":["${repository}"]}' > _output/plan.json`,
    build: `set -eu
cd ${name}
branch="$(git branch --show-current)"
echo 'Hello from Forge' > hello.txt
git add hello.txt
git commit --quiet -m 'feat: say hello'
git push --quiet -u origin "$branch"
${post} https://api.github.com/repos/${repository}/pulls -d '{"title":"feat: say hello","body":"Adds hello.txt.","head":"'"$branch"'","base":"main","draft":true}' > /dev/null`,
    review: `set -eu
number="$(jq -r '.[0].number' _input/pull-requests.json)"
test -f ${name}/hello.txt
${post} "https://api.github.com/repos/${repository}/pulls/$number/reviews" -d '{"event":"COMMENT","body":"hello.txt is there. Nothing to fix."}' > /dev/null
mkdir -p _output
echo '{"reviews":[{"repo":"${repository}","verdict":"approve","summary":"It adds the file the plan asks for."}]}' > _output/review.json`,
  };

  return commands;
}

const isToolResult = ({ type }) => type === 'tool_result';
const isToolUse = ({ type }) => type === 'tool_use';
const isBuild = (station) => station === 'build';
const isModelList = (call) => call === 'GET /v1/models';

function stationOf(body) {
  const text = JSON.stringify(body);
  const [station] = Object.entries(MARKERS).find(([, marker]) => text.includes(marker)) ?? [];

  return station;
}

function resultsOf({ messages = [] }) {
  const results = messages.flatMap(({ content }) => (Array.isArray(content) ? content.filter(isToolResult) : []));

  return results;
}

function toEvents({ content, stop_reason, ...message }) {
  const { output_tokens } = message.usage;
  const blocks = content.flatMap((block, index) => {
    const [start, delta] =
      isToolUse(block)
        ? [{ ...block, input: {} }, { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }]
        : [{ ...block, text: '' }, { type: 'text_delta', text: block.text }];

    return [
      { type: 'content_block_start', index, content_block: start },
      { type: 'content_block_delta', index, delta },
      { type: 'content_block_stop', index },
    ];
  });

  return [
    { type: 'message_start', message: { ...message, content: [], stop_reason: null } },
    ...blocks,
    { type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens } },
    { type: 'message_stop' },
  ];
}

// NOTE: the names of the credentials a request has, never their values; as in the real API, each counts only in its own header
function credentialsOf({ planToken, apiKey }, { headers }, call) {
  // NOTE: the real model list also reads an API key sent as Bearer, which is how forge sends it
  const keyAsBearer = isModelList(call) && headers.authorization === `Bearer ${apiKey}`;
  const slots = [
    { sent: headers.authorization, expected: `Bearer ${keyAsBearer ? apiKey : planToken}`, name: keyAsBearer ? 'api key' : 'plan token' },
    { sent: headers['x-api-key'], expected: apiKey, name: 'api key' },
  ];

  const names = slots.filter(({ sent }) => sent).map(({ sent, expected, name }) => (sent === expected ? name : 'unknown'));

  return names;
}

// NOTE: Claude Code also asks for small things, such as a title, with no shell to offer
function nextStep({ repository }, station, body) {
  const shell = body.tools?.find(({ name }) => name.toLowerCase().endsWith('shell'));
  const { length: results } = resultsOf(body);

  if (!station || !shell || results) return { type: 'text', text: 'Done.' };

  const id = `toolu_${randomUUID().replaceAll('-', '')}`;
  const { [station]: command } = commandsFor(repository);

  return { type: 'tool_use', id, name: shell.name, input: { command } };
}

function toMessage(step, model) {
  const id = `msg_${randomUUID().replaceAll('-', '')}`;
  const stop_reason = isToolUse(step) ? 'tool_use' : 'end_turn';

  return { id, type: 'message', role: 'assistant', model, content: [step], stop_reason, stop_sequence: null, usage: USAGE };
}

function sendMessage(res, message, isStream) {
  if (!isStream) {
    sendJson(res, 200, message);

    return;
  }

  const events = toEvents(message).map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  const text = events.join('');

  res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(text);
}

async function answerMessages(settings, res, body, entry) {
  const { model, stream, tools = [] } = body;
  const station = stationOf(body);
  const step = nextStep(settings, station, body);
  const message = toMessage(step, model);
  const found = resultsOf(body);
  const results = JSON.stringify(found).slice(0, MAX_LOGGED);

  settings.log({ ...entry, status: 200, model, station, answer: step.type, tools: tools.length, results });

  if (isToolUse(step) && isBuild(station)) await setTimeout(settings.buildPauseMs);

  sendMessage(res, message, stream);
}

// NOTE: the agent asks with an empty body whether a gateway has this API, and counts on a 400
function refusalOf(call, credentials, body) {
  if (!CALLS.includes(call)) return { status: 404, answer: NOT_FOUND, unknown: true };

  if (!credentials.length || credentials.includes('unknown')) return { status: 401, answer: UNAUTHORIZED };

  if (!isModelList(call) && !body.messages) return { status: 400, answer: NO_BODY };

  return undefined;
}

async function answer(settings, req, res) {
  const { method } = req;
  const { pathname: path } = new URL(req.url, 'https://api.anthropic.com');
  const call = `${method} ${path}`;
  const body = await readJson(req);
  const credentials = credentialsOf(settings, req, call);
  const entry = { method, path, credentials };
  const refusal = refusalOf(call, credentials, body);

  if (refusal) {
    const { answer: refused, ...logged } = refusal;

    settings.log({ ...entry, ...logged });
    sendJson(res, refusal.status, refused);
  } else if (isModelList(call)) {
    settings.log({ ...entry, status: 200 });
    sendJson(res, 200, MODELS);
  } else {
    await answerMessages(settings, res, body, entry);
  }
}

// NOTE: `buildPauseMs` holds the first answer to a build back, so the test can restart the controller meanwhile
export function createModel({ planToken, apiKey, repository, buildPauseMs = 0, log }) {
  const settings = { planToken, apiKey, repository, buildPauseMs, log };
  const handle = (req, res) => answer(settings, req, res);

  return { handle };
}

if (import.meta.main) {
  const { PLAN_TOKEN, API_KEY, REPOSITORY, BUILD_PAUSE_MS } = process.env;
  const buildPauseMs = Number(BUILD_PAUSE_MS);
  const { handle } = createModel({ planToken: PLAN_TOKEN, apiKey: API_KEY, repository: REPOSITORY, buildPauseMs, log: logLine });

  serveTls(handle);
}
