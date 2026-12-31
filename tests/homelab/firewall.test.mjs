// NOTE: firewall.sh and the controller's entrypoint, run with stand-ins for iptables, node and this machine's files
import { HAS_CHAIN, NO_CHAIN, check, createMachine, removeMachine, standIn, start } from '../utils/firewall.mjs';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { setTimeout } from 'timers/promises';
import assert from 'assert/strict';
import { join } from 'path';

describe('the firewall', () => {
  const LIMIT_MS = 15_000;
  const POLL_MS = 50;

  let machine;

  const isHealthy = (status) => status === 0;

  async function waitFor(holds) {
    const end = Date.now() + LIMIT_MS;

    while (!holds()) {
      assert.ok(Date.now() < end, `not within ${LIMIT_MS} ms: ${holds}`);
      await setTimeout(POLL_MS);
    }
  }

  function readRules() {
    const path = join(machine.dir, 'rules.txt');
    const rules = readFileSync(path, 'utf8').split('\n');

    return rules;
  }

  beforeEach(() => {
    machine = createMachine();
  });

  afterEach(() => removeMachine(machine));

  it('allows DNS and public HTTPS, and refuses private ranges and all the rest', async () => {
    const running = start(machine, 'firewall.sh');

    await waitFor(() => running.output.includes('in place'));

    const rules = readRules();
    const agentRules = rules.filter((line) => line.startsWith('-A FORGE-AGENTS '));
    const jumps = rules.filter((line) => line.startsWith('-I '));

    assert.match(running.output, /DNS servers agents may ask directly: 192\.168\.1\.1 9\.9\.9\.9/);
    assert.deepEqual(agentRules, [
      '-A FORGE-AGENTS -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN',
      '-A FORGE-AGENTS -o forge-agents -j RETURN',
      '-A FORGE-AGENTS -d 192.168.1.1 -p udp --dport 53 -j RETURN',
      '-A FORGE-AGENTS -d 192.168.1.1 -p tcp --dport 53 -j RETURN',
      '-A FORGE-AGENTS -d 9.9.9.9 -p udp --dport 53 -j RETURN',
      '-A FORGE-AGENTS -d 9.9.9.9 -p tcp --dport 53 -j RETURN',
      '-A FORGE-AGENTS -d 10.0.0.0/8 -j REJECT',
      '-A FORGE-AGENTS -d 172.16.0.0/12 -j REJECT',
      '-A FORGE-AGENTS -d 192.168.0.0/16 -j REJECT',
      '-A FORGE-AGENTS -d 169.254.0.0/16 -j REJECT',
      '-A FORGE-AGENTS -d 100.64.0.0/10 -j REJECT',
      '-A FORGE-AGENTS -p tcp --dport 443 -j RETURN',
      '-A FORGE-AGENTS -j REJECT',
    ]);

    assert.deepEqual(jumps, [
      '-I DOCKER-USER 1 -i forge-agents -j FORGE-AGENTS',
      '-I INPUT 1 -i forge-agents -j FORGE-AGENTS-HOST',
    ]);
  });

  it('is healthy for this boot only, and not once it stopped', async () => {
    const running = start(machine, 'firewall.sh');

    await waitFor(() => existsSync(machine.marker) && isHealthy(check(machine)));
    writeFileSync(machine.bootId, 'next-boot\n');

    const status = check(machine);

    assert.equal(status, 1);
    writeFileSync(machine.bootId, 'this-boot\n');
    running.child.kill('SIGTERM');
    await waitFor(() => !existsSync(machine.marker));
  });

  it("takes Docker's rules of iptables-legacy with this machine's lock", async () => {
    standIn(machine, 'iptables-nft', NO_CHAIN);
    standIn(machine, 'iptables-legacy', HAS_CHAIN);
    standIn(machine, 'iptables-legacy-restore', `cat > "${machine.dir}/rules.txt"`);
    rmSync(machine.lock);
    writeFileSync(machine.lock, '');

    const running = start(machine, 'firewall.sh');

    await waitFor(() => running.output.includes('in place'));

    const status = check(machine);
    const rules = readRules();
    const hasJump = rules.includes('-I DOCKER-USER 1 -i forge-agents -j FORGE-AGENTS');

    assert.equal(status, 0);
    assert.ok(hasJump);
  });

  const failures = [
    { name: 'Docker does not use iptables', stub: ['iptables-nft', NO_CHAIN], message: /iptables-nft: No chain by that name iptables-legacy: No chain/ },
    { name: 'the rules are refused', stub: ['iptables-nft-restore', 'echo "Bad rule" >&2; exit 2'], message: /Bad rule/ },
    { name: "iptables-legacy has no lock of this machine's", stub: ['iptables-legacy', HAS_CHAIN], message: /^No agent will start: Docker uses iptables-legacy here\. Set XTABLES_LOCK=\/xtables\.lock in \.env$/m },
  ];

  for (const { name, stub, message } of failures) {
    it(`is not healthy and says why when ${name}`, async () => {
      standIn(machine, ...stub);
      writeFileSync(machine.marker, 'this-boot\n');

      const running = start(machine, 'firewall.sh');

      await waitFor(() => running.output.includes('could not be applied'));

      const status = check(machine);
      const output = running.output.replaceAll(machine.dir, '');

      assert.match(output, message);
      assert.equal(status, 1);
    });
  }

  it('holds the controller back until it is in place, and stops it when it is lost', async () => {
    standIn(machine, 'node', 'echo "started $*"; trap "echo stopped; exit 0" TERM; while true; do sleep 0.1; done');
    writeFileSync(machine.marker, 'an-earlier-boot\n');

    const running = start(machine, 'controller.sh');

    await waitFor(() => running.output.includes('Waiting for the firewall'));
    assert.doesNotMatch(running.output, /started/);
    writeFileSync(machine.marker, 'this-boot\n');
    await waitFor(() => running.output.includes('started dist/index.js'));
    rmSync(machine.marker);
    await waitFor(() => running.output.includes('stopped'));
    assert.match(running.output, /not in place any more/);
  });
});
