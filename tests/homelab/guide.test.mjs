// NOTE: the guide's commands that could lose the database, run with a stand-in for docker
import { readCommands, runCommand } from '../utils/docker.mjs';
import { before, describe, it } from 'node:test';
import assert from 'assert/strict';

describe("the guide's backup", () => {
  const EARLIER = 'earlier copy\n';
  const DUMP = 'compose exec -T postgres pg_dump -U forge -Fc forge';
  const PREPARE = [
    'compose stop forge forge-controller',
    'compose up -d --wait postgres',
    'compose exec -T postgres dropdb -U forge --if-exists forge_restored',
    'compose exec -T postgres createdb -U forge forge_restored',
  ];

  const RESTORE = 'compose exec -T postgres pg_restore -U forge -d forge_restored --single-transaction';
  const REPLACE = [
    'compose exec -T postgres dropdb -U forge --if-exists --force forge',
    'compose exec -T postgres psql -U forge -d postgres -c ALTER DATABASE forge_restored RENAME TO forge',
    'compose up -d',
  ];

  let backUp;
  let restore;

  before(() => {
    [backUp, restore] = readCommands('Back up');
  });

  it('replaces the earlier copy', () => {
    const result = runCommand(backUp, { dump: EARLIER });

    assert.deepEqual(result, { status: 0, calls: [DUMP], dump: 'new copy\n' });
  });

  it('keeps the earlier copy when it fails', () => {
    const result = runCommand(backUp, { dump: EARLIER, failing: 'pg_dump' });

    assert.deepEqual(result, { status: 1, calls: [DUMP], dump: EARLIER });
  });

  it('is restored next to the database, and then takes its place', () => {
    const result = runCommand(restore, { dump: EARLIER });

    assert.deepEqual(result, { status: 0, calls: [...PREPARE, RESTORE, ...REPLACE], dump: EARLIER });
  });

  it('leaves the database alone when it cannot be restored', () => {
    const result = runCommand(restore, { dump: EARLIER, failing: 'pg_restore' });

    assert.deepEqual(result, { status: 1, calls: [...PREPARE, RESTORE], dump: EARLIER });
  });

  it('leaves the database alone when there is no copy', () => {
    const result = runCommand(restore, {});

    assert.deepEqual(result, { status: 1, calls: PREPARE, dump: undefined });
  });
});
