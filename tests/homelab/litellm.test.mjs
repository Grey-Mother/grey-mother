// NOTE: the entrypoint of the optional LiteLLM service, with a stand-in for LiteLLM itself
import { createMachine, removeMachine, standIn, start } from '../utils/firewall.mjs';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'assert/strict';

describe("LiteLLM's entrypoint", () => {
  const ARGS = ['--port', '4000'];
  const REFUSAL = 'Set LITELLM_MASTER_KEY in .env\n';

  let machine;

  beforeEach(() => {
    machine = createMachine();
    standIn(machine, 'litellm', 'echo "started $*"');
  });

  afterEach(() => removeMachine(machine));

  const cases = [
    { name: 'starts with a master key', settings: { LITELLM_MASTER_KEY: 'sk-made-up' }, status: 0, output: 'started --port 4000\n' },
    { name: 'refuses to start without one', settings: {}, status: 1, output: REFUSAL },
    { name: 'refuses to start with an empty one', settings: { LITELLM_MASTER_KEY: '' }, status: 1, output: REFUSAL },
  ];

  for (const { name, settings, status, output } of cases) {
    it(name, async () => {
      const running = start(machine, 'litellm.sh', { args: ARGS, settings });
      const ended = await running.ended;

      assert.deepEqual({ status: ended, output: running.output }, { status, output });
    });
  }
});
