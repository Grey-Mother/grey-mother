// NOTE: firewall.sh and the entrypoints of compose.yaml in a folder of their own, with stand-ins for iptables and this machine's files
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { spawn, spawnSync } from 'child_process';
import { join, resolve } from 'path';
import { tmpdir } from 'os';

const HOMELAB = resolve(import.meta.dirname, '../../homelab');
const ENTRYPOINT = / {4}entrypoint:\n {6}- sh\n {6}- -c\n {6}- \|\n((?: {8}.*\n)+)/;
export const HAS_CHAIN = 'case "$*" in *"-S DOCKER-USER"*) exit 0 ;; *) exit 1 ;; esac';
export const NO_CHAIN = 'echo "No chain by that name" >&2; exit 1';

function envOf({ dir }) {
  const bin = join(dir, 'bin');
  const env = { PATH: `${bin}:${process.env.PATH}` };

  return env;
}

export function standIn({ dir }, name, script) {
  const path = join(dir, 'bin', name);

  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
}

// NOTE: the same script, with its fixed paths moved into the machine's folder
function install({ dir, bootId, lock }, name, script) {
  const path = join(dir, name);
  const moved = script
    .replaceAll('/run/forge-firewall', `${dir}/run`)
    .replaceAll('/run/xtables.lock', lock)
    .replaceAll('/proc/sys/kernel/random/boot_id', bootId)
    .replaceAll('/host/', `${dir}/host/`);

  writeFileSync(path, moved);
}

function readBundle(name) {
  const path = join(HOMELAB, name);
  const text = readFileSync(path, 'utf8');

  return text;
}

function entrypointOf(service) {
  const compose = readBundle('compose.yaml');
  const [, definition] = compose.split(`\n  ${service}:\n`);
  const [, block] = definition.match(ENTRYPOINT);
  const entrypoint = block.replace(/^ {8}/gm, '').replaceAll('$$', () => '$');

  return entrypoint;
}

function installScripts(machine) {
  const firewall = readBundle('firewall.sh');
  const controller = entrypointOf('forge-controller');
  const litellm = entrypointOf('litellm');

  install(machine, 'firewall.sh', firewall);
  install(machine, 'controller.sh', controller);
  install(machine, 'litellm.sh', litellm);
}

function writeIn({ dir }, name, text) {
  const path = join(dir, name);

  writeFileSync(path, text);
}

export function createMachine() {
  const prefix = join(tmpdir(), 'firewall-');
  const dir = mkdtempSync(prefix);
  const machine = { dir, marker: `${dir}/run/boot-id`, bootId: `${dir}/boot_id`, lock: `${dir}/xtables.lock`, children: [] };

  for (const name of ['bin', 'run', 'host/systemd-resolve']) mkdirSync(`${dir}/${name}`, { recursive: true });
  writeFileSync(machine.bootId, 'this-boot\n');
  writeIn(machine, 'host/resolv.conf', 'nameserver 127.0.0.53\nnameserver 192.168.1.1\nnameserver fe80::1\n');
  writeIn(machine, 'host/systemd-resolve/resolv.conf', 'nameserver 192.168.1.1\nnameserver 9.9.9.9\n');
  // NOTE: what compose.yaml mounts there unless XTABLES_LOCK is set
  symlinkSync('/dev/null', machine.lock);
  installScripts(machine);
  standIn(machine, 'iptables-nft', HAS_CHAIN);
  standIn(machine, 'iptables-nft-restore', `cat > "${dir}/rules.txt"`);
  standIn(machine, 'iptables-legacy', NO_CHAIN);

  return machine;
}

export function start(machine, name, { args = [], settings = {} } = {}) {
  const path = join(machine.dir, name);
  const env = { ...envOf(machine), ...settings };
  const child = spawn('sh', [path, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const ended = new Promise((done) => child.on('close', done));
  const printed = [];
  const running = {
    child,
    ended,
    get output() {
      const text = printed.join('');

      return text;
    },
  };

  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => printed.push(data));
  machine.children.push(child);

  return running;
}

// NOTE: the exit status of the health check
export function check(machine) {
  const path = join(machine.dir, 'firewall.sh');
  const env = envOf(machine);
  const { status } = spawnSync('sh', [path, 'check'], { env });

  return status;
}

const isGone = ({ code }) => code === 'ESRCH';

// NOTE: ends whole groups, as a script's background jobs outlive it when it is not a container's first process
export function removeMachine({ dir, children }) {
  for (const { pid } of children) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (err) {
      if (!isGone(err)) throw err;
    }
  }

  rmSync(dir, { recursive: true, force: true });
}
