// federal bill catalog: sync from congress.gov and list for the main page.
import { fetchText } from './http.js';
import { billLabel, billUrl, currentCongress } from './federal.js';
import { billsStore } from './bills-db.js';
import { STATUS_FILTERS, STATUS_LABELS, classifyBillStatus } from './bill-status.js';

export { STATUS_FILTERS, STATUS_LABELS, classifyBillStatus } from './bill-status.js';

const SYNC_TTL = 15 * 60 * 1000;
const PAGE_SIZE = 250;
// a visitor-triggered refresh pulls a few newest pages, not the whole congress.
const INCREMENTAL_PAGES = 2;
const LIST_DEFAULT = 30;
const LIST_MAX = 100;

// bills/joint resolutions can become law. simple/concurrent resolutions usually cannot.
export const BILL_TYPES = ['HR', 'S', 'HJRES', 'SJRES'];
export const RESOLUTION_TYPES = ['HRES', 'SRES', 'HCONRES', 'SCONRES'];

// turn url/query knobs into store filters. citizens care about chamber, bills vs resolutions, and recency.
export function parseListFilters({ chamber = '', measure = '', since = '', status = '', q = '', now = Date.now() } = {}) {
  const chamberFilter = chamber === 'House' || chamber === 'Senate' ? chamber : null;
  let types = null;
  if (measure === 'bills') types = BILL_TYPES;
  else if (measure === 'resolutions') types = RESOLUTION_TYPES;

  let sinceDate = null;
  const days = since === '7d' || since === '7' ? 7 : since === '30d' || since === '30' ? 30 : 0;
  if (days) {
    const d = new Date(now);
    d.setUTCDate(d.getUTCDate() - days);
    sinceDate = d.toISOString().slice(0, 10);
  }

  const statusFilter = STATUS_FILTERS.has(status) ? status : null;
  const query = String(q || '').trim().slice(0, 100) || null;
  return {
    chamber: chamberFilter,
    types,
    sinceDate,
    status: statusFilter,
    q: query,
    measure: measure === 'bills' || measure === 'resolutions' ? measure : '',
    since: days ? `${days}d` : '',
  };
}

export function mapApiBill(b) {
  const type = String(b.type || '').toUpperCase();
  const number = String(b.number || '');
  const congress = +b.congress;
  return {
    congress,
    type,
    number,
    title: b.title || '',
    introducedDate: b.introducedDate || null,
    latestActionDate: b.latestAction?.actionDate || null,
    latestActionText: b.latestAction?.text || '',
    originChamber: b.originChamber || '',
    updateDate: b.updateDate || b.updateDateIncludingText || null,
    url: billUrl(congress, type, number),
  };
}

export function presentBill(row) {
  const status = row.status || classifyBillStatus(row.latestActionText);
  return {
    ...row,
    status,
    statusLabel: STATUS_LABELS[status] || STATUS_LABELS.other,
    billLabel: billLabel(row.type, row.number),
    date: row.latestActionDate || row.introducedDate,
    summary: row.latestActionText
      ? `Latest action (${row.latestActionDate || 'unknown date'}): ${row.latestActionText}`
      : '',
    source: 'Congress.gov',
    level: 'federal',
    kind: 'bill',
  };
}

async function fetchBillPage(congress, { offset, limit, apiKey, sort = 'updateDate+desc' }) {
  const key = apiKey || 'DEMO_KEY';
  const url = `https://api.congress.gov/v3/bill/${congress}?format=json&limit=${limit}&offset=${offset}&sort=${encodeURIComponent(sort)}&api_key=${encodeURIComponent(key)}`;
  const data = JSON.parse(await fetchText(url, { timeout: 30000 }));
  if (data.error) throw new Error(data.error.message || 'Congress.gov API error');
  return {
    bills: (data.bills || []).map(mapApiBill),
    total: data.pagination?.count ?? null,
    next: data.pagination?.next || null,
  };
}

// pull pages from congress.gov and upsert. full=true walks the whole congress.
export async function syncBills(congress, {
  store = billsStore(),
  apiKey = process.env.CONGRESS_API_KEY,
  full = false,
  pages = INCREMENTAL_PAGES,
  now = Date.now(),
  pauseMs = 0,
} = {}) {
  const out = { upserted: 0, pages: 0, total: null, problem: '' };
  try {
    let offset = 0;
    const maxPages = full ? Infinity : pages;
    while (out.pages < maxPages) {
      const page = await fetchBillPage(congress, { offset, limit: PAGE_SIZE, apiKey });
      out.total = page.total;
      if (!page.bills.length) break;
      out.upserted += await store.upsert(page.bills);
      out.pages++;
      offset += page.bills.length;
      if (!page.next || offset >= (page.total ?? offset)) break;
      if (pauseMs) await new Promise((r) => setTimeout(r, pauseMs));
    }
    await store.markChecked(congress, now, { full });
  } catch (e) {
    out.problem = e.message;
  }
  return out;
}

const syncJobs = new WeakMap();
function sharedSync(congress, store, opts) {
  if (!syncJobs.has(store)) syncJobs.set(store, new Map());
  const jobs = syncJobs.get(store);
  if (!jobs.has(congress)) {
    jobs.set(congress, syncBills(congress, { ...opts, store }).finally(() => jobs.delete(congress)));
  }
  return jobs.get(congress);
}

// list bills for the main page. refreshes a few newest pages when the catalog is stale or empty.
export async function listLegislation({
  congress,
  limit = LIST_DEFAULT,
  offset = 0,
  chamber = '',
  measure = '',
  since = '',
  status = '',
  q = '',
  store = billsStore(),
  apiKey = process.env.CONGRESS_API_KEY,
  now = Date.now(),
  sync = true,
} = {}) {
  const { congress: current } = currentCongress(new Date(now));
  const which = congress || current;
  const take = Math.min(LIST_MAX, Math.max(1, +limit || LIST_DEFAULT));
  const skip = Math.max(0, +offset || 0);
  const filters = parseListFilters({ chamber, measure, since, status, q, now });

  let syncResult = null;
  if (sync) {
    const checked = await store.checkedAt(which);
    const empty = (await store.count(which)) === 0;
    if (empty || !checked || now - checked > SYNC_TTL) {
      syncResult = await sharedSync(which, store, { apiKey, full: false, pages: empty ? 4 : INCREMENTAL_PAGES, now });
    }
  }

  const listOpts = {
    limit: take,
    offset: skip,
    chamber: filters.chamber,
    types: filters.types,
    sinceDate: filters.sinceDate,
    status: filters.status,
    q: filters.q,
  };
  const rows = await store.list(which, listOpts);
  const total = await store.count(which, listOpts);
  return {
    congress: which,
    total,
    limit: take,
    offset: skip,
    filters: {
      chamber: filters.chamber || '',
      measure: filters.measure,
      since: filters.since,
      status: filters.status || '',
      q: filters.q || '',
    },
    bills: rows.map(presentBill),
    sync: syncResult,
    generatedAt: new Date(now).toISOString(),
  };
}
