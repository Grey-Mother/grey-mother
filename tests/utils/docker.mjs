// NOTE: scenario.mjs, run with a stand-in for docker
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { spawnSync } from 'child_process';
import { join, resolve } from 'path';
import { tmpdir } from 'os';

const SCENARIO = resolve(import.meta.dirname, '../homelab/scenario.mjs');
const LIMIT_MS = 30_000;

// NOTE: `events` is what "docker events" does, `inspect` what "docker inspect" does; every other command does nothing
export function runScenario({ events, inspect = 'exit 1' }) {
  const prefix = join(tmpdir(), 'scenario-');
  const dir = mkdtempSync(prefix);
  const docker = join(dir, 'docker');
  const env = { PATH: `${dir}:${process.env.PATH}`, E2E_LOGS: dir, E2E_WORK: dir };

  writeFileSync(docker, `#!/bin/sh\ncase "$1" in\n  events) ${events} ;;\n  inspect) ${inspect} ;;\nesac\n`);
  chmodSync(docker, 0o755);

  const { status, stderr } = spawnSync(process.execPath, [SCENARIO, 'api-key'], { env, encoding: 'utf8', timeout: LIMIT_MS });

  rmSync(dir, { recursive: true, force: true });

  return { status, stderr };
}
