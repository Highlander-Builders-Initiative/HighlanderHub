import { existsSync, readFileSync, writeFileSync } from 'node:fs';

// The app's club directory is built from pipeline/accounts.json on every
// install, dev server, build and test run, so a roster edit needs no second
// file. src/lib/public-clubs.json is generated and gitignored: never edit it.
const root = new URL('../', import.meta.url);
const read = (path) => JSON.parse(readFileSync(new URL(path, root), 'utf8'));
const write = (path, value) => writeFileSync(new URL(path, root), `${JSON.stringify(value)}\n`);

// Handles that posted events, from private pipeline state when this checkout
// has it; a public clone uses the last committed snapshot.
if (existsSync(new URL('pipeline/data/account_activity.json', root))) {
  write('src/lib/club-activity.json',
    { activityHandles: Object.keys(read('pipeline/data/account_activity.json')) });
}
const { activityHandles } = read('src/lib/club-activity.json');
const accounts = read('pipeline/accounts.json').accounts;
write('src/lib/public-clubs.json', {
  accounts: accounts.map(({ handle, label, category }) => ({ handle, label, category })),
  activityHandles,
});
