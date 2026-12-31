// NOTE: firewall.sh and the controller's entrypoint in a folder of their own, with stand-ins for iptables and this machine's files
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { spawn, spawnSync } from 'child_process';
import { join, resolve } from 'path';
import { tmpdir } from 'os';

const HOMELAB = resolve(import.meta.dirname, '../../homelab');
const ENTRYPOINT = /^ {4}entrypoint:\n {6}- sh\n {6}- -c\n {6}- \|\n((?: {8}.*\n)+)/m;
const HAS_CHAIN = 'case "$*" in *"-S DOCKER-USER"*) exit 0 ;; *) exit 1 ;; esac';

export const NO_CHAIN = 'echo "No chain by that name" >&2; exit 1';

const envOf = ({ dir }) => ({ PATH: `${join(dir, 'bin')}:${process.env.PATH}` });

export function standIn({ dir }, name, script) {
  const path = join(dir, 'bin', name);

  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
}

// NOTE: the same script, with its fixed paths moved into the machine's folder
function install({ dir }, name, script) {
  const path = join(dir, name);
  const moved = script
    .replaceAll('/run/forge-firewall', join(dir, 'run'))
    .replaceAll('/proc/sys/kernel/random/boot_id', join(dir, 'boot_id'))
    .replaceAll('/host/', `${dir}/host/`);

  writeFileSync(path, moved);
}

function installScripts(machine) {
  const firewall = readFileSync(join(HOMELAB, 'firewall.sh'), 'utf8');
  const compose = readFileSync(join(HOMELAB, 'compose.yaml'), 'utf8');
  const [, block] = compose.match(ENTRYPOINT);
  const entrypoint = block.replace(/^ {8}/gm, '').replaceAll('$$', () => '$');

  install(machine, 'firewall.sh', firewall);
  install(machine, 'entrypoint.sh', entrypoint);
}

export function createMachine() {
  const prefix = join(tmpdir(), 'firewall-');
  const dir = mkdtempSync(prefix);
  const machine = { dir, marker: join(dir, 'run/boot-id'), bootId: join(dir, 'boot_id'), children: [] };

  for (const name of ['bin', 'run', 'host/systemd-resolve']) mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(machine.bootId, 'this-boot\n');
  writeFileSync(join(dir, 'host/resolv.conf'), 'nameserver 127.0.0.53\nnameserver 192.168.1.1\nnameserver fe80::1\n');
  writeFileSync(join(dir, 'host/systemd-resolve/resolv.conf'), 'nameserver 192.168.1.1\nnameserver 9.9.9.9\n');
  installScripts(machine);
  standIn(machine, 'iptables-nft', HAS_CHAIN);
  standIn(machine, 'iptables-nft-restore', `cat > "${dir}/rules.txt"`);
  standIn(machine, 'iptables-legacy', NO_CHAIN);

  return machine;
}

export function start(machine, name) {
  const path = join(machine.dir, name);
  const env = envOf(machine);
  const child = spawn('sh', [path], { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const running = { child, output: '', ended: new Promise((done) => child.on('exit', done)) };

  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => (running.output += data));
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

// NOTE: ends whole groups, as a script's background jobs outlive it when it is not a container's first process
export function removeMachine({ dir, children }) {
  for (const { pid } of children) process.kill(-pid, 'SIGKILL');
  rmSync(dir, { recursive: true, force: true });
}
