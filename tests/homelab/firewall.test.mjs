// NOTE: firewall.sh and the controller's entrypoint, run with stand-ins for iptables, node and this machine's files
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { spawn, spawnSync } from 'child_process';
import { setTimeout } from 'timers/promises';
import { join, resolve } from 'path';
import assert from 'assert/strict';
import { tmpdir } from 'os';

describe('the firewall', () => {
  const HOMELAB = resolve(import.meta.dirname, '../../homelab');
  const LIMIT_MS = 15_000;
  const POLL_MS = 50;
  const HAS_CHAIN = 'case "$*" in *"-S DOCKER-USER"*) exit 0 ;; *) exit 1 ;; esac';
  const NO_CHAIN = 'echo "No chain by that name" >&2; exit 1';

  let dir;
  let marker;
  let bootId;
  let children;

  function standIn(name, script) {
    const path = join(dir, 'bin', name);

    writeFileSync(path, `#!/bin/sh\n${script}\n`);
    chmodSync(path, 0o755);
  }

  // NOTE: the same script, with its fixed paths moved into the test's folder
  function local(script) {
    const moved = script
      .replaceAll('/run/forge-firewall', join(dir, 'run'))
      .replaceAll('/proc/sys/kernel/random/boot_id', join(dir, 'boot_id'))
      .replaceAll('/host/', `${dir}/host/`);

    return moved;
  }

  const env = () => ({ PATH: `${join(dir, 'bin')}:${process.env.PATH}` });

  function start(file) {
    const child = spawn('sh', [file], { env: env(), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const running = { child, output: '', ended: new Promise((done) => child.on('exit', done)) };

    for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => (running.output += data));
    children.push(child);

    return running;
  }

  async function waitFor(check) {
    const end = Date.now() + LIMIT_MS;

    while (!check()) {
      assert.ok(Date.now() < end, `not within ${LIMIT_MS} ms: ${check}`);
      await setTimeout(POLL_MS);
    }
  }

  function check() {
    const { status } = spawnSync('sh', [join(dir, 'firewall.sh'), 'check'], { env: env() });

    return status;
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'firewall-'));
    marker = join(dir, 'run/boot-id');
    bootId = join(dir, 'boot_id');
    children = [];
    for (const name of ['bin', 'run', 'host/systemd-resolve']) mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(bootId, 'this-boot\n');
    writeFileSync(join(dir, 'host/resolv.conf'), 'nameserver 127.0.0.53\nnameserver 192.168.1.1\nnameserver fe80::1\n');
    writeFileSync(join(dir, 'host/systemd-resolve/resolv.conf'), 'nameserver 192.168.1.1\nnameserver 9.9.9.9\n');
    writeFileSync(join(dir, 'firewall.sh'), local(readFileSync(join(HOMELAB, 'firewall.sh'), 'utf8')));
    standIn('iptables-nft', HAS_CHAIN);
    standIn('iptables-nft-restore', `cat > "${dir}/rules.txt"`);
    standIn('iptables-legacy', NO_CHAIN);
  });

  afterEach(() => {
    // NOTE: the whole group, as a script's background jobs outlive it when it is not a container's first process
    for (const { pid } of children) process.kill(-pid, 'SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  });

  it('allows DNS and public HTTPS, and refuses private ranges and all the rest', async () => {
    const running = start(join(dir, 'firewall.sh'));

    await waitFor(() => running.output.includes('in place'));

    const rules = readFileSync(join(dir, 'rules.txt'), 'utf8').split('\n');

    assert.match(running.output, /DNS servers agents may ask directly: 192\.168\.1\.1 9\.9\.9\.9/);
    assert.deepEqual(rules.filter((line) => line.startsWith('-A FORGE-AGENTS ')), [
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
    assert.deepEqual(rules.filter((line) => line.startsWith('-I ')), [
      '-I DOCKER-USER 1 -i forge-agents -j FORGE-AGENTS',
      '-I INPUT 1 -i forge-agents -j FORGE-AGENTS-HOST',
    ]);
  });

  it('is healthy for this boot only, and not once it stopped', async () => {
    const running = start(join(dir, 'firewall.sh'));

    await waitFor(() => existsSync(marker) && check() === 0);
    writeFileSync(bootId, 'next-boot\n');
    assert.equal(check(), 1);
    writeFileSync(bootId, 'this-boot\n');
    running.child.kill('SIGTERM');
    await running.ended;
    assert.equal(existsSync(marker), false);
  });

  const failures = [
    { name: 'Docker does not use iptables', stub: ['iptables-nft', NO_CHAIN], message: /iptables-nft: No chain by that name iptables-legacy: No chain/ },
    { name: 'the rules are refused', stub: ['iptables-nft-restore', 'echo "Bad rule" >&2; exit 2'], message: /Bad rule/ },
  ];

  for (const { name, stub, message } of failures) {
    it(`is not healthy and says why when ${name}`, async () => {
      standIn(...stub);
      writeFileSync(marker, 'this-boot\n');

      const running = start(join(dir, 'firewall.sh'));

      await waitFor(() => running.output.includes('could not be applied'));
      assert.match(running.output, message);
      assert.equal(check(), 1);
    });
  }

  it('holds the controller back until it is in place, and stops it when it is lost', async () => {
    const compose = readFileSync(join(HOMELAB, 'compose.yaml'), 'utf8');
    const [, block] = compose.match(/^ {4}entrypoint:\n {6}- sh\n {6}- -c\n {6}- \|\n((?: {8}.*\n)+)/m);
    const script = block.replace(/^ {8}/gm, '').replaceAll('$$', () => '$');

    writeFileSync(join(dir, 'entrypoint.sh'), local(script));
    standIn('node', 'echo "started $*"; trap "echo stopped; exit 0" TERM; while true; do sleep 0.1; done');
    writeFileSync(marker, 'an-earlier-boot\n');

    const running = start(join(dir, 'entrypoint.sh'));

    await waitFor(() => running.output.includes('Waiting for the firewall'));
    assert.doesNotMatch(running.output, /started/);
    writeFileSync(marker, 'this-boot\n');
    await waitFor(() => running.output.includes('started dist/index.js'));
    rmSync(marker);
    await waitFor(() => running.output.includes('stopped'));
    assert.match(running.output, /not in place any more/);
  });
});
