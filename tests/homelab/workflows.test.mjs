// NOTE: no release without the end-to-end test, and none without the bundle; read as text, as there is no YAML parser here
import { before, describe, it } from 'node:test';
import { join, resolve } from 'path';
import assert from 'assert/strict';
import { readFileSync } from 'fs';

describe('the workflows', () => {
  const WORKFLOWS = resolve(import.meta.dirname, '../../.github/workflows');

  let release;
  let e2e;

  const isFound = (index) => index >= 0;

  // NOTE: from the job's name to the next line with as little indentation
  function job(text, name) {
    const pattern = new RegExp(`^  ${name}:\\n((?:(?:    .*)?\\n)*)`, 'm');
    const [, body = ''] = text.match(pattern) ?? [];

    return body;
  }

  function read(name) {
    const path = join(WORKFLOWS, name);
    const text = readFileSync(path, 'utf8');

    return text;
  }

  before(() => {
    release = read('release-tag.yml');
    e2e = read('homelab-e2e.yml');
  });

  it('release only after the end-to-end test passed', () => {
    const gate = job(release, 'e2e');
    const body = job(release, 'release');

    assert.match(gate, /^    uses: \.\/\.github\/workflows\/homelab-e2e\.yml$/m);
    assert.match(body, /^    needs: e2e$/m);
    // NOTE: with a condition of its own, the job could run although the test failed
    assert.doesNotMatch(body, /^    if:/m);
  });

  it('make the bundle before they publish anything, and attach it', () => {
    const body = job(release, 'release');
    const bundle = body.indexOf('scripts/homelab-bundle.sh "$RUNNER_TEMP/homelab"');
    const publish = body.indexOf('- name: Publish the chart');
    const isMade = isFound(bundle);
    const isMadeFirst = bundle < publish;

    assert.ok(isMade, 'The bundle is not made');
    assert.ok(isMadeFirst, 'The bundle is made after the chart is published');
    assert.match(body, /gh release create (?:.*\\\n)*.*"\$RUNNER_TEMP\/homelab\/forge-homelab-\$\{TAG#v\}\.tar\.gz"/);
  });

  it('run the test that is in this repository', () => {
    assert.match(e2e, /^ +run: tests\/homelab\/run\.sh --images "\$IMAGES"$/m);
  });
});
