// NOTE: scenario.mjs and the commands of the guide, run with a stand-in for docker
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { spawnSync } from 'child_process';
import { join, resolve } from 'path';
import { tmpdir } from 'os';

const SCENARIO = resolve(import.meta.dirname, '../homelab/scenario.mjs');
const GUIDE = resolve(import.meta.dirname, '../../homelab/README.md');
const LIMIT_MS = 30_000;

// NOTE: a folder with the stand-in, for the PATH; it also keeps what the commands write
function createDocker(script) {
  const prefix = join(tmpdir(), 'docker-');
  const dir = mkdtempSync(prefix);
  const docker = join(dir, 'docker');

  writeFileSync(docker, `#!/bin/sh\n${script}\n`);
  chmodSync(docker, 0o755);

  return dir;
}

function removeDocker(dir) {
  rmSync(dir, { recursive: true, force: true });
}

// NOTE: `events` is what "docker events" does, `inspect` what "docker inspect" does; every other command does nothing
export function runScenario({ events, inspect = 'exit 1' }) {
  const dir = createDocker(`case "$1" in\n  events) ${events} ;;\n  inspect) ${inspect} ;;\nesac`);
  const env = { PATH: `${dir}:${process.env.PATH}`, E2E_LOGS: dir, E2E_WORK: dir };
  const { status, stderr, error } = spawnSync(process.execPath, [SCENARIO, 'api-key'], { env, encoding: 'utf8', timeout: LIMIT_MS });

  removeDocker(dir);

  if (error) throw error;

  return { status, stderr };
}

// NOTE: the command blocks in a section of the guide
export function readCommands(section) {
  const guide = readFileSync(GUIDE, 'utf8');
  const [, rest] = guide.split(`\n## ${section}\n`);
  const [text] = rest.split('\n## ');
  const commands = [...text.matchAll(/^```bash\n([^]*?)^```$/gm)].map(([, command]) => command);

  return commands;
}

function readIfThere(path) {
  const text = existsSync(path) ? readFileSync(path, 'utf8') : undefined;

  return text;
}

// NOTE: `dump` is the copy that is already there; a docker command with `failing` in it fails, and pg_dump prints "new copy"
export function runCommand(command, { dump, failing = 'nothing' }) {
  const dir = createDocker(`echo "$*" >> calls.txt
case "$*" in
  *"${failing}"*) exit 1 ;;
  *pg_dump*) echo 'new copy' ;;
esac`);

  const file = join(dir, 'forge.dump');
  const list = join(dir, 'calls.txt');
  const env = { PATH: `${dir}:${process.env.PATH}` };

  if (dump) writeFileSync(file, dump);

  const { status } = spawnSync('bash', ['-c', command], { cwd: dir, env, timeout: LIMIT_MS });
  const calls = readFileSync(list, 'utf8').trim().split('\n');
  const kept = readIfThere(file);

  removeDocker(dir);

  return { status, calls, dump: kept };
}
