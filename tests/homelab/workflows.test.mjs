// What the workflows promise about the homelab bundle: no release without the end-to-end test, and
// none without the bundle. Read as text, as there is no YAML parser here.
import { describe, it } from 'node:test';
import { join, resolve } from 'path';
import assert from 'assert/strict';
import { readFileSync } from 'fs';

const WORKFLOWS = resolve(import.meta.dirname, '../../.github/workflows');

describe('release-tag.yml', () => {
  const text = readFileSync(join(WORKFLOWS, 'release-tag.yml'), 'utf8');

  // NOTE: from the job's name to the next line with as little indentation
  function job(name) {
    const [, body = ''] = text.match(new RegExp(`^  ${name}:\\n((?:(?:    .*)?\\n)*)`, 'm')) ?? [];

    return body;
  }

  it('releases only after the end-to-end test passed', () => {
    assert.match(job('e2e'), /^    uses: \.\/\.github\/workflows\/homelab-e2e\.yml$/m);
    assert.match(job('release'), /^    needs: e2e$/m);
    // NOTE: with a condition of its own, the job could run although the test failed
    assert.doesNotMatch(job('release'), /^    if:/m);
  });

  it('makes the bundle before it publishes anything, and attaches it', () => {
    const release = job('release');
    const bundle = release.indexOf('scripts/homelab-bundle.sh "$RUNNER_TEMP/homelab"');
    const publish = release.indexOf('- name: Publish the chart');

    assert.ok(bundle >= 0, 'The bundle is not made');
    assert.ok(bundle < publish, 'The bundle is made after the chart is published');
    assert.match(release, /gh release create (?:.*\\\n)*.*"\$RUNNER_TEMP\/homelab\/forge-homelab-\$\{TAG#v\}\.tar\.gz"/);
  });
});

describe('homelab-e2e.yml', () => {
  it('runs the test that is in this repository', () => {
    const text = readFileSync(join(WORKFLOWS, 'homelab-e2e.yml'), 'utf8');

    assert.match(text, /^ +run: tests\/homelab\/run\.sh --images "\$IMAGES"$/m);
  });
});
