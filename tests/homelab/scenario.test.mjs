// NOTE: only how scenario.mjs ends when it cannot watch the agents; the scenarios themselves need Docker
import { runScenario } from '../utils/docker.mjs';
import { describe, it } from 'node:test';
import assert from 'assert/strict';

describe('scenario.mjs', () => {
  const CREATED = '{"Action":"create","Actor":{"ID":"abc","Attributes":{"name":"agent-1","forge.role":"agent","forge.run-id":"run-1"}}}';

  const failures = [
    { name: 'docker events ends early', docker: { events: 'exit 3' }, message: /^Error: "docker events" ended early, with 3$/m },
    {
      name: 'a container is gone before it is looked at',
      docker: { events: `echo '${CREATED}'; exec sleep 5 2> /dev/null`, inspect: 'echo "No such object: abc" >&2; exit 1' },
      message: /^Error: Command failed: docker inspect abc\nNo such object: abc$/m,
    },
  ];

  for (const { name, docker, message } of failures) {
    it(`fails and says why when ${name}`, () => {
      const { status, stderr } = runScenario(docker);

      assert.equal(status, 1);
      assert.match(stderr, message);
    });
  }
});
