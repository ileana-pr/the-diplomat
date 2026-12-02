import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { pickHouseDownloads, houseVotes } from '../lib/federal.js';
import { memoryStore } from '../lib/house-db.js';
import { clearCache } from '../lib/http.js';

const MINUTE = 60 * 1000;
const START = Date.parse('2026-11-12T12:00:00Z');

beforeEach(() => clearCache());

// a made-up clerk.house.gov. `max` is the highest roll that exists.
function fakeHouse(max, { refuse = false, bad = new Set() } = {}) {
  const site = { max, refuse, bad, indexes: 0, files: [] };
  const file = (n) => `<?xml version="1.0"?><rollcall-vote><vote-metadata><rollcall-num>${n}</rollcall-num><legis-num>H R ${1000 + n}</legis-num><vote-question>On Passage</vote-question><vote-result>Passed</vote-result><action-date>10-Nov-2026</action-date><vote-desc>Sample act ${n}</vote-desc><vote-totals><totals-by-vote><yea-total>220</yea-total><nay-total>210</nay-total></totals-by-vote></vote-totals></vote-metadata><vote-data><recorded-vote><legislator name-id="R000007" party="D" state="VA" role="legislator">Districtseven</legislator><vote>Nay</vote></recorded-vote><recorded-vote><legislator name-id="R000005" party="R" state="MD" role="legislator">Elsewhere</legislator><vote>Yea</vote></recorded-vote></vote-data></rollcall-vote>`;
  globalThis.fetch = async (url) => {
    url = String(url);
    if (site.refuse) return new Response('Access Denied', { status: 403, statusText: 'Forbidden' });
    if (url.includes('index.asp')) {
      site.indexes++;
      return new Response(`rollnumber=${site.max}`, { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
    const m = url.match(/roll(\d+)\.xml$/);
    if (m) {
      const n = +m[1];
      if (n < 1 || n > site.max) return new Response('<xml>Error sanitizing file</xml>');
      if (site.bad.has(n)) return new Response('<html>Access Denied</html>');
      site.files.push(n);
      return new Response(file(n));
    }
    return new Response('not mocked', { status: 404, statusText: 'Not Found' });
  };
  return site;
}

test('each visit downloads up to 20 files it does not have, newest first', async () => {
  const site = fakeHouse(45);
  const store = memoryStore();

  const first = await houseVotes(2026, 'VA', { store, now: START });
  assert.deepEqual(site.files, Array.from({ length: 20 }, (_, i) => 45 - i));
  assert.equal(first.added, 20);
  assert.equal(first.votes.length, 20);

  const second = await houseVotes(2026, 'VA', { store, now: START + MINUTE });
  assert.deepEqual(site.files.slice(20), Array.from({ length: 20 }, (_, i) => 25 - i));
  assert.equal(second.votes.length, 40);

  const third = await houseVotes(2026, 'VA', { store, now: START + 2 * MINUTE });
  assert.equal(third.added, 5);
  assert.equal(third.votes.length, 45);
  assert.equal(site.indexes, 1, 'the highest roll is checked once in 15 minutes');
});

test('a saved roll is not downloaded again', async () => {
  const site = fakeHouse(3);
  const store = memoryStore();
  await houseVotes(2026, 'VA', { store, now: START });
  assert.equal(site.files.length, 3);

  const later = await houseVotes(2026, 'VA', { store, now: START + 16 * MINUTE });
  assert.equal(site.indexes, 2, 'the highest roll is checked again after 15 minutes');
  assert.equal(site.files.length, 3, 'no vote file is downloaded twice');
  assert.equal(later.added, 0);
  assert.equal(later.votes.length, 3);
});

test('new rolls after the catalog grows are downloaded next', async () => {
  const site = fakeHouse(3);
  const store = memoryStore();
  await houseVotes(2026, 'VA', { store, now: START });
  assert.equal(site.files.length, 3);

  site.max = 5;
  site.files = [];
  const later = await houseVotes(2026, 'VA', { store, now: START + 16 * MINUTE });
  assert.deepEqual(site.files, [5, 4]);
  assert.equal(later.added, 2);
  assert.equal(later.votes.length, 5);
});

test('only the representatives for the state asked about are returned', async () => {
  fakeHouse(1);
  const store = memoryStore();
  const va = await houseVotes(2026, 'VA', { store, now: START });
  assert.deepEqual(va.votes[0].positions, { R000007: 'Nay' });
  assert.match(va.votes[0].url, /Votes\/20261$/);
  const md = await houseVotes(2026, 'MD', { store, now: START });
  assert.deepEqual(md.votes[0].positions, { R000005: 'Yea' });
});

test('saved votes still show when the clerk refuses', async () => {
  const site = fakeHouse(3);
  const store = memoryStore();
  await houseVotes(2026, 'VA', { store, now: START });

  site.refuse = true;
  const later = await houseVotes(2026, 'VA', { store, now: START + 16 * MINUTE });
  assert.equal(later.votes.length, 3);
  assert.match(later.problem, /403/);

  await assert.rejects(houseVotes(2026, 'VA', { store: memoryStore(), now: START }), /403/);
});

test('a page that is not a roll call is not saved', async () => {
  const site = fakeHouse(2, { bad: new Set([2]) });
  const store = memoryStore();
  const first = await houseVotes(2026, 'VA', { store, now: START });
  assert.deepEqual(first.votes.map((v) => v.number), [1]);

  site.bad = new Set();
  const retry = await houseVotes(2026, 'VA', { store, now: START + 3 * MINUTE });
  assert.deepEqual(retry.votes.map((v) => v.number), [2, 1]);
  assert.deepEqual(site.files, [1, 2]);
});

test('two visits at once do not download the same file', async () => {
  const store = memoryStore();
  await store.saveCatalog(2026, 2, START);
  const pending = await store.pending(2026, START);
  assert.deepEqual(await store.claim(2026, pending.map((r) => r.number), START), [1, 2]);
  assert.deepEqual(await store.claim(2026, [1, 2], START + MINUTE), []);
  assert.deepEqual(await store.pending(2026, START + MINUTE), []);
  assert.deepEqual(await store.claim(2026, [1, 2], START + 3 * MINUTE), [1, 2], 'a stalled download is tried again');
});

test('the download list stops at 20, newest first', () => {
  const pending = Array.from({ length: 30 }, (_, i) => ({ number: 100 + i, fileMark: null }));
  const picked = pickHouseDownloads(pending);
  assert.equal(picked.length, 20);
  assert.equal(picked[0].number, 129);
  assert.equal(picked.at(-1).number, 110);
});
