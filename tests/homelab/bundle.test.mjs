// NOTE: scripts/homelab-bundle.sh, run on a copy of the repository
import { CHART, PIPELINE, createCopy, edit, removeCopy, standInForHelm } from '../utils/bundle.mjs';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { spawnSync } from 'child_process';
import assert from 'assert/strict';
import { join } from 'path';

describe('homelab-bundle.sh', () => {
  let copy;
  let output;

  function bundle() {
    const result = spawnSync('bash', [join(copy, 'scripts/homelab-bundle.sh'), output], {
      env: { ...process.env, PATH: `${join(copy, 'bin')}:${process.env.PATH}` },
      encoding: 'utf8',
    });

    return result;
  }

  function chartVersions() {
    const text = readFileSync(join(copy, CHART), 'utf8');
    const components = [...text.matchAll(/- name: (\S+)\n\s+version: (\S+)/g)].map(([, name, version]) => [name, version]);

    return { chart: text.match(/^version: (\S+)$/m)[1], ...Object.fromEntries(components) };
  }

  function unpacked() {
    const name = `forge-homelab-${chartVersions().chart}`;
    const dir = join(output, name);
    const { status, stderr } = spawnSync('tar', ['-xzf', join(output, `${name}.tar.gz`), '-C', output], { encoding: 'utf8' });

    assert.equal(status, 0, stderr);

    return dir;
  }

  beforeEach(() => {
    copy = createCopy();
    output = join(copy, 'output');
  });

  afterEach(() => removeCopy(copy));

  it('names the versions of Chart.yaml, and leaves no placeholder', () => {
    const { status, stderr } = bundle();

    assert.equal(status, 0, stderr);

    const dir = unpacked();
    const versions = chartVersions();
    const compose = readFileSync(join(dir, 'compose.yaml'), 'utf8');
    const images = [...compose.matchAll(/ghcr\.io\/grey-mother\/(\S+)\/tags:v(\S+)/g)].map(([, name, version]) => `${name} ${version}`);

    assert.deepEqual([...new Set(images)].sort(), [
      `agent ${versions.agent}`,
      `forge ${versions.forge}`,
      `forge-controller ${versions['forge-controller']}`,
      `forge-ui ${versions['forge-ui']}`,
    ]);

    for (const file of readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())) {
      assert.doesNotMatch(readFileSync(join(file.parentPath, file.name), 'utf8'), /@[A-Z_]+@/, file.name);
    }
  });

  it('ships the pipeline of that version of forge', () => {
    bundle();

    assert.equal(readFileSync(join(unpacked(), 'pipeline.yaml'), 'utf8'), PIPELINE);
    assert.match(
      readFileSync(join(copy, 'helm.txt'), 'utf8'),
      new RegExp(`^pull oci://ghcr.io/grey-mother/charts/forge --version ${chartVersions().forge} `),
    );
  });

  it('holds only its own files, never a key or a .env that lies next to them', () => {
    mkdirSync(join(copy, 'homelab/files/github-app'), { recursive: true });
    writeFileSync(join(copy, 'homelab/files/github-app/private-key.pem'), 'a key');
    writeFileSync(join(copy, 'homelab/.env'), 'CONTROLLER_TOKEN=a-token');
    bundle();

    assert.deepEqual(readdirSync(unpacked(), { recursive: true }).sort(), [
      '.env.example',
      'README.md',
      'compose.yaml',
      'files',
      'files/README.md',
      'firewall.sh',
      'litellm',
      'litellm/config.yaml',
      'pipeline.yaml',
    ]);
  });

  it('has a guide with both security warnings', () => {
    bundle();

    const guide = readFileSync(join(unpacked(), 'README.md'), 'utf8').replace(/\s+/g, ' ');

    assert.match(guide, /With sign-in off, an agent could approve and merge its own work/);
    assert.match(guide, /The controller holds the Docker socket, which is root on this machine/);
  });

  const failures = [
    {
      name: 'a component has no version',
      change: () => edit(copy, CHART, /(- name: agent\n)\s+version: \S+\n/, '$1'),
      message: /The version of agent in .*Chart\.yaml, '', is not X\.Y\.Z/,
    },
    {
      name: 'the chart has a pre-release version',
      change: () => edit(copy, CHART, /^version: \S+$/m, 'version: 1.0.0-rc.1'),
      message: /The version of grey-mother in .*Chart\.yaml, '1\.0\.0-rc\.1', is not X\.Y\.Z/,
    },
    {
      name: 'a placeholder has no version',
      change: () => edit(copy, 'homelab/compose.yaml', '@AGENT_VERSION@', '@OTHER_VERSION@'),
      message: /@OTHER_VERSION@[\s\S]*The placeholders above have no version/,
    },
    {
      name: "forge's chart cannot be downloaded",
      change: () => standInForHelm(copy, 'echo "Error: not found" >&2; exit 1'),
      message: /Error: not found/,
    },
  ];

  for (const { name, change, message } of failures) {
    it(`stops with an error and makes no bundle when ${name}`, () => {
      change();

      const { status, stderr } = bundle();
      const made = existsSync(output) ? readdirSync(output) : [];

      assert.notEqual(status, 0);
      assert.match(stderr, message);
      assert.deepEqual(made, []);
    });
  }
});
