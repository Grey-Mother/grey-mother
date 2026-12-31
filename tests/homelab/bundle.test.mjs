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
    const script = join(copy, 'scripts/homelab-bundle.sh');
    const bin = join(copy, 'bin');
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
    const result = spawnSync('bash', [script, output], { env, encoding: 'utf8' });

    return result;
  }

  function read(...names) {
    const path = join(...names);
    const text = readFileSync(path, 'utf8');

    return text;
  }

  function chartVersions() {
    const text = read(copy, CHART);
    const [, chart] = text.match(/^version: (\S+)$/m);
    const components = [...text.matchAll(/- name: (\S+)\n\s+version: (\S+)/g)].map(([, name, version]) => [name, version]);
    const versions = { chart, ...Object.fromEntries(components) };

    return versions;
  }

  function unpacked() {
    const { chart } = chartVersions();
    const dir = join(output, `forge-homelab-${chart}`);
    const { status, stderr } = spawnSync('tar', ['-xzf', `${dir}.tar.gz`, '-C', output], { encoding: 'utf8' });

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
    const compose = read(dir, 'compose.yaml');
    const images = [...compose.matchAll(/ghcr\.io\/grey-mother\/(\S+)\/tags:v(\S+)/g)].map(([, name, version]) => `${name} ${version}`);
    const named = [...new Set(images)].sort();
    const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());

    assert.deepEqual(named, [
      `agent ${versions.agent}`,
      `forge ${versions.forge}`,
      `forge-controller ${versions['forge-controller']}`,
      `forge-ui ${versions['forge-ui']}`,
    ]);

    for (const { parentPath, name } of files) {
      const text = read(parentPath, name);

      assert.doesNotMatch(text, /@[A-Z_]+@/, name);
    }
  });

  it('ships the pipeline of that version of forge', () => {
    bundle();

    const dir = unpacked();
    const pipeline = read(dir, 'pipeline.yaml');
    const asked = read(copy, 'helm.txt');
    const { forge } = chartVersions();
    const isThatVersion = asked.startsWith(`pull oci://ghcr.io/grey-mother/charts/forge --version ${forge} `);

    assert.equal(pipeline, PIPELINE);
    assert.ok(isThatVersion, asked);
  });

  it('holds only its own files, never a key or a .env that lies next to them', () => {
    mkdirSync(`${copy}/homelab/files/github-app`, { recursive: true });
    writeFileSync(`${copy}/homelab/files/github-app/private-key.pem`, 'a key');
    writeFileSync(`${copy}/homelab/.env`, 'CONTROLLER_TOKEN=a-token');
    bundle();

    const dir = unpacked();
    const files = readdirSync(dir, { recursive: true }).sort();

    assert.deepEqual(files, [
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

    const dir = unpacked();
    const guide = read(dir, 'README.md').replace(/\s+/g, ' ');

    assert.match(guide, /With sign-in off, an agent could approve and merge its own work/);
    assert.match(guide, /The controller holds the Docker socket, which is root on this machine/);
  });

  const failures = [
    {
      name: 'a component has no version',
      change: () => edit(copy, CHART, /(- name: agent\n)\s+version: \S+\n/, '$1'),
      message: /^The version of agent in chart\/grey-mother\/Chart\.yaml, '', is not X\.Y\.Z\n$/,
    },
    {
      name: 'the chart has a pre-release version',
      change: () => edit(copy, CHART, /^version: \S+$/m, 'version: 1.0.0-rc.1'),
      message: /^The version of grey-mother in chart\/grey-mother\/Chart\.yaml, '1\.0\.0-rc\.1', is not X\.Y\.Z\n$/,
    },
    {
      name: 'a placeholder has no version',
      change: () => edit(copy, 'homelab/compose.yaml', '@AGENT_VERSION@', '@OTHER_VERSION@'),
      message: /^\S+\/compose\.yaml:\d+:.*@OTHER_VERSION@\nThe placeholders above have no version\n$/,
    },
    {
      name: "forge's chart cannot be downloaded",
      change: () => standInForHelm(copy, 'echo "Error: not found" >&2; exit 1'),
      message: /^Error: not found\n$/,
    },
  ];

  for (const { name, change, message } of failures) {
    it(`stops with an error and makes no bundle when ${name}`, () => {
      change();

      const { status, stderr } = bundle();
      const made = existsSync(output) ? readdirSync(output) : [];

      assert.equal(status, 1);
      assert.match(stderr, message);
      assert.deepEqual(made, []);
    });
  }
});
