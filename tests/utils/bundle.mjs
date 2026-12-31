// NOTE: a copy of the repository's bundle files, which a test may change, with a stand-in for helm
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import assert from 'assert/strict';
import { tmpdir } from 'os';

const ROOT = resolve(import.meta.dirname, '../..');
export const CHART = 'chart/grey-mother/Chart.yaml';
export const PIPELINE = 'version: 1\n';

// NOTE: it keeps what it was asked in helm.txt
export function standInForHelm(copy, script) {
  const bin = join(copy, 'bin');
  const helm = join(bin, 'helm');

  mkdirSync(bin, { recursive: true });
  writeFileSync(helm, `#!/usr/bin/env bash\necho "$*" >> "${copy}/helm.txt"\n${script}\n`);
  chmodSync(helm, 0o755);
}

export function createCopy() {
  const prefix = join(tmpdir(), 'homelab-bundle-');
  const copy = mkdtempSync(prefix);

  for (const path of ['homelab', 'scripts', CHART]) {
    const from = join(ROOT, path);
    const to = join(copy, path);

    cpSync(from, to, { recursive: true });
  }

  standInForHelm(copy, `mkdir -p "\${@: -1}/forge" && printf '${PIPELINE.trim()}\\n' > "\${@: -1}/forge/pipeline.yaml"`);

  return copy;
}

export function edit(copy, file, from, to) {
  const path = join(copy, file);
  const text = readFileSync(path, 'utf8');
  const edited = text.replace(from, to);

  assert.notEqual(edited, text, `nothing to change in ${file}`);
  writeFileSync(path, edited);
}

export function removeCopy(copy) {
  rmSync(copy, { recursive: true, force: true });
}
