// NOTE: only how scenario.mjs ends when it cannot watch the agents; the scenarios themselves need Docker
import { beforeEach, describe, it } from 'node:test';
import { runScenario } from '../utils/docker.mjs';
import { randomUUID } from 'crypto';
import assert from 'assert/strict';

describe('scenario.mjs', () => {
  let id;
  let created;

  beforeEach(() => {
    const runId = randomUUID();

    id = randomUUID();
    created = JSON.stringify({ Action: 'create', Actor: { ID: id, Attributes: { name: 'agent', 'forge.role': 'agent', 'forge.run-id': runId } } });
  });

  it('fails and says why when docker events ends early', () => {
    const { status, stderr } = runScenario({ events: 'exit 3' });

    assert.equal(status, 1);
    assert.match(stderr, /^Error: "docker events" ended early, with 3$/m);
  });

  // NOTE: the sleep outlasts the limit of runScenario, so this also fails when the script leaves "docker events" behind
  it('fails and says why when a container is gone before it is looked at', () => {
    const events = `echo '${created}'; exec sleep 60`;
    const { status, stderr } = runScenario({ events, inspect: `echo "No such object: ${id}" >&2; exit 1` });
    const message = new RegExp(`^Error: Command failed: docker inspect ${id}\\nNo such object: ${id}$`, 'm');

    assert.equal(status, 1);
    assert.match(stderr, message);
  });

  it("fails and says why when a container's log cannot be kept", () => {
    const started = JSON.stringify({ Action: 'start', Actor: { ID: id, Attributes: { name: 'missing/agent', 'forge.role': 'agent' } } });
    const { status, stderr } = runScenario({ events: `echo '${started}'; exec sleep 60` });

    assert.equal(status, 1);
    assert.match(stderr, /Error: ENOENT: no such file or directory, open '\S+\/missing\/agent\.log'/);
    // NOTE: without a listener Node ends the script itself, before it reports the ticket
    assert.doesNotMatch(stderr, /Unhandled 'error' event/);
  });
});
