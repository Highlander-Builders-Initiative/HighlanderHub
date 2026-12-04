import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// A public clone: the roster and the committed activity snapshot, no private state.
function publicClone() {
  const root = mkdtempSync(join(tmpdir(), 'highlander-public-'));
  for (const path of ['scripts', 'pipeline', 'src/lib']) mkdirSync(join(root, path), { recursive: true });
  for (const path of ['scripts/generate-public-clubs.mjs', 'pipeline/accounts.json', 'src/lib/club-activity.json']) {
    copyFileSync(new URL(`../${path}`, import.meta.url), join(root, path));
  }
  return root;
}
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const generate = (root) => execFileSync(process.execPath, [join(root, 'scripts/generate-public-clubs.mjs')]);

test('the club directory is built from accounts.json, so a roster edit needs no second file', () => {
  const root = publicClone();
  try {
    // c013239 removed an account from accounts.json and left the committed
    // directory listing it. Replay that edit: the directory follows.
    const roster = readJson(join(root, 'pipeline/accounts.json'));
    const [removed, ...kept] = roster.accounts;
    writeFileSync(join(root, 'pipeline/accounts.json'), JSON.stringify({ ...roster, accounts: kept }));
    generate(root);
    const directory = readJson(join(root, 'src/lib/public-clubs.json'));
    assert.deepEqual(directory.accounts,
      kept.map(({ handle, label, category }) => ({ handle, label, category })));
    assert.ok(!directory.accounts.some(({ handle }) => handle === removed.handle));
    assert.deepEqual(directory.activityHandles, readJson(join(root, 'src/lib/club-activity.json')).activityHandles);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('private activity refreshes the committed snapshot', () => {
  const root = publicClone();
  try {
    mkdirSync(join(root, 'pipeline/data'));
    writeFileSync(join(root, 'pipeline/data/account_activity.json'), JSON.stringify({ new_club: {}, acm_ucr: {} }));
    generate(root);
    assert.deepEqual(readJson(join(root, 'src/lib/club-activity.json')).activityHandles, ['new_club', 'acm_ucr']);
    assert.deepEqual(readJson(join(root, 'src/lib/public-clubs.json')).activityHandles, ['new_club', 'acm_ucr']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the generated directory is not committed', () => {
  const tracked = execFileSync('git', ['ls-files', 'src/lib/public-clubs.json'], { encoding: 'utf8' });
  assert.equal(tracked, '', 'src/lib/public-clubs.json is generated: git rm --cached it');
  assert.ok(existsSync(new URL('../src/lib/public-clubs.json', import.meta.url)));
});
