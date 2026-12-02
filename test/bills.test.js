import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mapApiBill, presentBill, syncBills, listLegislation, classifyBillStatus } from '../lib/bills.js';
import { memoryStore, resetBillsStore } from '../lib/bills-db.js';
import { billLabel } from '../lib/federal.js';

const START = Date.parse('2026-12-02T12:00:00Z');
const MINUTE = 60 * 1000;

beforeEach(() => resetBillsStore());

function fakeCongress(allBills) {
  const site = { calls: [], bills: allBills };
  globalThis.fetch = async (url) => {
    url = String(url);
    site.calls.push(url);
    const offset = +(url.match(/offset=(\d+)/)?.[1] || 0);
    const limit = +(url.match(/limit=(\d+)/)?.[1] || 20);
    const bills = site.bills.slice(offset, offset + limit);
    const total = site.bills.length;
    const next = offset + bills.length < total
      ? `https://api.congress.gov/v3/bill/119?offset=${offset + bills.length}&limit=${limit}&format=json`
      : null;
    return new Response(JSON.stringify({ bills, pagination: { count: total, next } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  return site;
}

const sample = (n, daysAgo = 0) => ({
  congress: 119,
  type: n % 2 ? 'HR' : 'S',
  number: String(1000 + n),
  title: `Sample bill ${n}`,
  introducedDate: '2025-01-15',
  latestAction: { actionDate: `2026-11-${String(30 - daysAgo).padStart(2, '0')}`, text: `Action ${n}` },
  originChamber: n % 2 ? 'House' : 'Senate',
  updateDate: `2026-12-0${1 + (n % 2)}`,
});

test('mapApiBill builds a congress.gov link and label fields', () => {
  const row = mapApiBill(sample(1));
  assert.equal(row.type, 'HR');
  assert.equal(row.latestActionDate, '2026-11-30');
  assert.match(row.url, /119th-congress\/house-bill\/1001$/);
  assert.equal(billLabel(row.type, row.number), 'H.R. 1001');
  assert.equal(presentBill(row).billLabel, 'H.R. 1001');
  assert.match(presentBill(row).summary, /Action 1/);
});

test('sync upserts pages and listLegislation returns newest activity first', async () => {
  // 300 bills forces a second page at the real page size of 250.
  const all = Array.from({ length: 300 }, (_, i) => sample(i + 1, Math.min(i, 20)));
  const site = fakeCongress(all);
  const store = memoryStore();
  const sync = await syncBills(119, { store, full: true, apiKey: 'k', now: START });
  assert.equal(sync.upserted, 300);
  assert.equal(sync.pages, 2);
  assert.equal(site.calls.length, 2);

  const listed = await listLegislation({ congress: 119, store, sync: false, now: START, limit: 3 });
  assert.equal(listed.total, 300);
  assert.equal(listed.bills[0].latestActionDate, '2026-11-30');
  assert.equal(listed.bills[0].number, '1001');
});

test('listLegislation refreshes when the catalog is empty', async () => {
  fakeCongress([sample(5), sample(6)]);
  const store = memoryStore();
  const listed = await listLegislation({ congress: 119, store, apiKey: 'k', now: START, limit: 5 });
  assert.equal(listed.total, 2);
  assert.equal(listed.sync.upserted, 2);
  assert.equal(listed.bills.length, 2);
});

test('listLegislation skips congress.gov when the catalog was just checked', async () => {
  const site = fakeCongress([sample(1)]);
  const store = memoryStore();
  await syncBills(119, { store, apiKey: 'k', now: START, pages: 1 });
  const calls = site.calls.length;
  const listed = await listLegislation({ congress: 119, store, apiKey: 'k', now: START + MINUTE });
  assert.equal(site.calls.length, calls, 'no new API call within the TTL');
  assert.equal(listed.sync, null);
  assert.equal(listed.bills.length, 1);
});

test('chamber filter keeps only house or senate origin', async () => {
  const store = memoryStore();
  await store.upsert([mapApiBill(sample(1)), mapApiBill(sample(2))]);
  const house = await listLegislation({ congress: 119, store, chamber: 'House', sync: false });
  assert.equal(house.total, 1);
  assert.equal(house.bills.length, 1);
  assert.equal(house.bills[0].originChamber, 'House');
});

test('measure filter separates bills from resolutions', async () => {
  const store = memoryStore();
  await store.upsert([
    mapApiBill(sample(1)),
    mapApiBill({ ...sample(2), type: 'HRES', number: '50', title: 'A ceremonial resolution', originChamber: 'House' }),
  ]);
  const bills = await listLegislation({ congress: 119, store, measure: 'bills', sync: false });
  const resolutions = await listLegislation({ congress: 119, store, measure: 'resolutions', sync: false });
  assert.equal(bills.total, 1);
  assert.equal(bills.bills[0].type, 'HR');
  assert.equal(resolutions.total, 1);
  assert.equal(resolutions.bills[0].type, 'HRES');
});

test('classifyBillStatus maps latest action text into citizen buckets', () => {
  assert.equal(classifyBillStatus('Referred to the House Committee on the Judiciary.'), 'committee');
  assert.equal(classifyBillStatus('Received in the Senate.'), 'moving');
  assert.equal(classifyBillStatus('Passed/agreed to in House'), 'moving');
  assert.equal(classifyBillStatus('Became Public Law No: 119-5.'), 'law');
  assert.equal(classifyBillStatus('Failed of passage in Senate'), 'failed');
});

test('status filter keeps only matching latest-action buckets', async () => {
  const store = memoryStore();
  await store.upsert([
    mapApiBill({ ...sample(1), latestAction: { actionDate: '2026-11-30', text: 'Referred to the House Committee on the Judiciary.' } }),
    mapApiBill({ ...sample(2), latestAction: { actionDate: '2026-11-29', text: 'Received in the Senate.' } }),
    mapApiBill({ ...sample(3), latestAction: { actionDate: '2026-11-28', text: 'Became Public Law No: 119-9.' } }),
  ]);
  const moving = await listLegislation({ congress: 119, store, status: 'moving', sync: false });
  const law = await listLegislation({ congress: 119, store, status: 'law', sync: false });
  assert.equal(moving.total, 1);
  assert.equal(moving.bills[0].status, 'moving');
  assert.equal(law.total, 1);
  assert.equal(law.bills[0].statusLabel, 'Became law');
});

test('since and search filters narrow the list', async () => {
  const store = memoryStore();
  await store.upsert([
    mapApiBill(sample(1, 0)),
    mapApiBill({ ...sample(3, 20), title: 'Rural broadband grants' }),
  ]);
  const week = await listLegislation({ congress: 119, store, since: '7d', sync: false, now: START });
  assert.equal(week.total, 1);
  assert.equal(week.bills[0].number, '1001');

  const found = await listLegislation({ congress: 119, store, q: 'broadband', sync: false, now: START });
  assert.equal(found.total, 1);
  assert.match(found.bills[0].title, /broadband/i);

  const byNumber = await listLegislation({ congress: 119, store, q: 'hr1001', sync: false, now: START });
  assert.equal(byNumber.total, 1);
  assert.equal(byNumber.bills[0].number, '1001');
});
