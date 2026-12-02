// downloads the full federal bill list for the current (or given) congress into the database.
// safe to run again: rows are upserted by congress + type + number.
import { loadEnv } from '../lib/env.js';
import { currentCongress } from '../lib/federal.js';
import { syncBills } from '../lib/bills.js';
import { billsStore, usingDatabase } from '../lib/bills-db.js';

loadEnv();

const arg = process.argv.find((a) => /^\d{2,3}$/.test(a));
const congress = arg ? +arg : currentCongress().congress;

console.log(`Syncing all bills for the ${congress}th Congress from Congress.gov...`);
if (!process.env.CONGRESS_API_KEY) {
  console.log('No CONGRESS_API_KEY set; using DEMO_KEY (easy to hit the rate limit).');
}
if (!usingDatabase()) {
  console.log('No DATABASE_URL; results stay in memory for this process only.');
}

const result = await syncBills(congress, {
  store: billsStore(),
  full: true,
  pauseMs: 200,
});

if (result.problem) {
  console.error(`Stopped early: ${result.problem}`);
  console.error(`Upserted ${result.upserted} rows across ${result.pages} pages (API total ${result.total ?? '?'}).`);
  process.exit(1);
}

const total = await billsStore().count(congress);
console.log(`Done. Upserted ${result.upserted} rows across ${result.pages} pages. Catalog now has ${total} bills (API reported ${result.total ?? '?'}).`);
