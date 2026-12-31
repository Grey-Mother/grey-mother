// A stand-in for api.anthropic.com whose model is a script: one shell command per station, which does
// the station's real work, then a last message.
import { logLine, readJson, sendJson, serveTls } from './server.mjs';
import { setTimeout } from 'timers/promises';
import { randomUUID } from 'crypto';

const MODEL = 'claude-opus-5-6';
const MAX_LOGGED = 2_000;
const NO_BODY = { type: 'error', error: { type: 'invalid_request_error', message: 'messages: Field required' } };
const UNAUTHORIZED = { type: 'error', error: { type: 'authentication_error', message: 'invalid credentials' } };
const NOT_FOUND = { type: 'error', error: { type: 'not_found_error', message: 'Not found' } };

// NOTE: text the agent's own prompt has for one station only, whatever the ticket says
const MARKERS = { plan: '_output/plan.json', build: 'DRAFT pull request', review: '_output/review.json' };

/** The command of each station, run in the agent's workspace. `repository` is owner/name. */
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

function stationOf(body) {
  const text = JSON.stringify(body);
  const [station] = Object.entries(MARKERS).find(([, marker]) => text.includes(marker)) ?? [];

  return station;
}

function resultsOf({ messages = [] }) {
  const results = messages.flatMap(({ content }) => (Array.isArray(content) ? content.filter(({ type }) => type === 'tool_result') : []));

  return results;
}

/** The content blocks of an answer in the events of the streaming API. */
function toEvents({ content, stop_reason, ...message }) {
  const blocks = content.flatMap((block, index) => {
    const [start, delta] =
      block.type === 'tool_use'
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
    { type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ];
}

/**
 * `planToken` and `apiKey` are the only credentials it takes. `buildPauseMs` keeps a build waiting
 * for its first answer, so the test can restart the controller meanwhile. `log` gets an entry per request.
 */
export function createModel({ planToken, apiKey, repository, buildPauseMs = 0, log }) {
  const commands = commandsFor(repository);

  // NOTE: the names of the credentials a request has, never their values
  function credentialsOf({ headers }) {
    const sent = [headers.authorization?.replace(/^Bearer /, ''), headers['x-api-key']].filter(Boolean);
    const names = sent.map((value) => ({ [planToken]: 'plan token', [apiKey]: 'api key' })[value] ?? 'unknown');

    return names;
  }

  function nextStep(station, body) {
    const shell = body.tools?.find(({ name }) => name.toLowerCase().endsWith('shell'));
    const isDone = resultsOf(body).length > 0;

    // NOTE: Claude Code also asks for small things, such as a title, with no shell to offer
    if (!station || !shell || isDone) return { type: 'text', text: 'Done.' };

    return { type: 'tool_use', id: `toolu_${randomUUID().replaceAll('-', '')}`, name: shell.name, input: { command: commands[station] } };
  }

  async function answerMessages(res, body, entry) {
    const station = stationOf(body);
    const step = nextStep(station, body);
    const isCall = step.type === 'tool_use';
    const message = {
      id: `msg_${randomUUID().replaceAll('-', '')}`,
      type: 'message',
      role: 'assistant',
      model: body.model,
      content: [step],
      stop_reason: isCall ? 'tool_use' : 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5 },
    };
    const results = JSON.stringify(resultsOf(body)).slice(0, MAX_LOGGED);

    log({ ...entry, status: 200, model: body.model, station, answer: step.type, tools: body.tools?.length ?? 0, results });

    if (isCall && station === 'build') await setTimeout(buildPauseMs);

    if (!body.stream) {
      sendJson(res, 200, message);

      return;
    }

    const events = toEvents(message).map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);

    res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(events.join(''));
  }

  async function handle(req, res) {
    const { pathname } = new URL(req.url, 'https://api.anthropic.com');
    const credentials = credentialsOf(req);
    const call = `${req.method} ${pathname}`;
    const entry = { method: req.method, path: pathname, credentials };
    const isKnownCall = ['POST /v1/messages', 'GET /v1/models'].includes(call);
    const refuse = (status, body, extra) => {
      log({ ...entry, status, ...extra });
      sendJson(res, status, body);
    };

    if (!isKnownCall) return refuse(404, NOT_FOUND, { unknown: true });

    if (!credentials.length || credentials.includes('unknown')) return refuse(401, UNAUTHORIZED);

    if (call === 'GET /v1/models') {
      log({ ...entry, status: 200 });

      return sendJson(res, 200, { data: [{ type: 'model', id: MODEL, display_name: 'Claude Opus 5.6', created_at: '2026-01-01T00:00:00Z' }], has_more: false });
    }

    const body = await readJson(req);

    // NOTE: the agent asks with an empty body whether a gateway has this API, and counts on this answer
    if (!body.messages) return refuse(400, NO_BODY);

    return answerMessages(res, body, entry);
  }

  return { handle };
}

if (import.meta.main) {
  const { PLAN_TOKEN, API_KEY, REPOSITORY, BUILD_PAUSE_MS } = process.env;
  const { handle } = createModel({ planToken: PLAN_TOKEN, apiKey: API_KEY, repository: REPOSITORY, buildPauseMs: Number(BUILD_PAUSE_MS), log: logLine });

  serveTls(handle);
}
