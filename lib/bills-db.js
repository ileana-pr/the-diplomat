// where the federal bill catalog is remembered between visits.
// postgres when DATABASE_URL is set. memory otherwise, which lasts until the program stops.
import { neon } from '@neondatabase/serverless';
import { STATUS_SQL, classifyBillStatus } from './bill-status.js';

export function usingDatabase() {
  return Boolean(process.env.DATABASE_URL && !process.env.NODE_TEST_CONTEXT);
}

let store;
export function billsStore() {
  if (!store) store = usingDatabase() ? dbStore(neon(process.env.DATABASE_URL)) : memoryStore();
  return store;
}

export function resetBillsStore() {
  store = undefined;
}

function rowFrom(r) {
  return {
    congress: r.congress,
    type: r.bill_type || r.type,
    number: String(r.number),
    title: r.title || '',
    introducedDate: r.introduced_date || r.introducedDate || null,
    latestActionDate: r.latest_action_date || r.latestActionDate || null,
    latestActionText: r.latest_action_text || r.latestActionText || '',
    originChamber: r.origin_chamber || r.originChamber || '',
    updateDate: r.update_date || r.updateDate || null,
    url: r.url || '',
  };
}

function matchesFilters(row, { chamber = null, types = null, sinceDate = null, status = null, q = null } = {}) {
  if (chamber && row.originChamber !== chamber) return false;
  if (types?.length && !types.includes(row.type)) return false;
  if (sinceDate && (!row.latestActionDate || row.latestActionDate < sinceDate)) return false;
  if (status && classifyBillStatus(row.latestActionText) !== status) return false;
  if (q) {
    const needle = q.toLowerCase();
    const compact = needle.replace(/[.\s]/g, '');
    const hay = `${row.title} ${row.type} ${row.number}`.toLowerCase();
    const hayCompact = `${row.type}${row.number}`.toLowerCase();
    if (!hay.includes(needle) && !hayCompact.includes(compact)) return false;
  }
  return true;
}

function sortRows(rows) {
  const stamp = (v) => (v ? +new Date(v) : 0);
  return rows.sort((a, b) =>
    stamp(b.latestActionDate) - stamp(a.latestActionDate)
    || stamp(b.updateDate) - stamp(a.updateDate)
    || stamp(b.introducedDate) - stamp(a.introducedDate)
    || a.type.localeCompare(b.type)
    || String(a.number).localeCompare(String(b.number), undefined, { numeric: true }));
}

function dbStore(sql) {
  return {
    async checkedAt(congress) {
      const rows = await sql`select checked_at from federal_bill_sync where congress = ${congress}`;
      return rows[0]?.checked_at ? +new Date(rows[0].checked_at) : null;
    },

    async markChecked(congress, now, { full = false } = {}) {
      const at = new Date(now);
      if (full) {
        await sql`insert into federal_bill_sync (congress, checked_at, full_synced_at)
          values (${congress}::int, ${at}::timestamptz, ${at}::timestamptz)
          on conflict (congress) do update set checked_at = excluded.checked_at, full_synced_at = excluded.full_synced_at`;
      } else {
        await sql`insert into federal_bill_sync (congress, checked_at)
          values (${congress}::int, ${at}::timestamptz)
          on conflict (congress) do update set checked_at = excluded.checked_at`;
      }
    },

    async upsert(rows) {
      if (!rows.length) return 0;
      const payload = rows.map((r) => ({
        congress: r.congress,
        bill_type: String(r.type).toUpperCase(),
        number: String(r.number),
        title: r.title || '',
        introduced_date: r.introducedDate || null,
        latest_action_date: r.latestActionDate || null,
        latest_action_text: r.latestActionText || '',
        origin_chamber: r.originChamber || '',
        update_date: r.updateDate || null,
        url: r.url || '',
      }));
      await sql`insert into federal_bills (
          congress, bill_type, number, title, introduced_date, latest_action_date,
          latest_action_text, origin_chamber, update_date, url)
        select * from jsonb_to_recordset(${JSON.stringify(payload)}::jsonb) as r(
          congress int, bill_type text, number text, title text, introduced_date date,
          latest_action_date date, latest_action_text text, origin_chamber text,
          update_date timestamptz, url text)
        on conflict (congress, bill_type, number) do update set
          title = excluded.title,
          introduced_date = excluded.introduced_date,
          latest_action_date = excluded.latest_action_date,
          latest_action_text = excluded.latest_action_text,
          origin_chamber = excluded.origin_chamber,
          update_date = excluded.update_date,
          url = excluded.url`;
      return payload.length;
    },

    async count(congress, filters = {}) {
      const { chamber = null, types = null, sinceDate = null, status = null, q = null } = filters;
      const typesParam = types?.length ? types : null;
      const like = q ? `%${q}%` : null;
      const compact = q ? `%${q.replace(/[.\s]/g, '')}%` : null;
      const statusKey = STATUS_SQL[status] ? status : null;
      const rows = await sql`
        select count(*)::int as n from federal_bills
        where congress = ${congress}
          and (${chamber}::text is null or origin_chamber = ${chamber})
          and (${typesParam}::text[] is null or bill_type = any(${typesParam}))
          and (${sinceDate}::date is null or latest_action_date >= ${sinceDate}::date)
          and (
            ${like}::text is null
            or title ilike ${like}
            or number ilike ${like}
            or bill_type ilike ${like}
            or (bill_type || number) ilike ${compact}
          )
          and (
            ${statusKey}::text is null
            or (${statusKey} = 'law' and latest_action_text ~* ${STATUS_SQL.law})
            or (${statusKey} = 'failed' and latest_action_text ~* ${STATUS_SQL.failed}
              and not latest_action_text ~* ${STATUS_SQL.law})
            or (${statusKey} = 'moving' and latest_action_text ~* ${STATUS_SQL.moving}
              and not latest_action_text ~* ${STATUS_SQL.law}
              and not latest_action_text ~* ${STATUS_SQL.failed})
            or (${statusKey} = 'committee' and latest_action_text ~* ${STATUS_SQL.committee}
              and not latest_action_text ~* ${STATUS_SQL.law}
              and not latest_action_text ~* ${STATUS_SQL.failed}
              and not latest_action_text ~* ${STATUS_SQL.moving})
          )`;
      return rows[0]?.n || 0;
    },

    // newest activity first: latest action, then update, then introduction.
    async list(congress, { limit = 30, offset = 0, chamber = null, types = null, sinceDate = null, status = null, q = null } = {}) {
      const typesParam = types?.length ? types : null;
      const like = q ? `%${q}%` : null;
      const compact = q ? `%${q.replace(/[.\s]/g, '')}%` : null;
      const statusKey = STATUS_SQL[status] ? status : null;
      const rows = await sql`
        select congress, bill_type, number, title, introduced_date, latest_action_date,
          latest_action_text, origin_chamber, update_date, url
        from federal_bills
        where congress = ${congress}
          and (${chamber}::text is null or origin_chamber = ${chamber})
          and (${typesParam}::text[] is null or bill_type = any(${typesParam}))
          and (${sinceDate}::date is null or latest_action_date >= ${sinceDate}::date)
          and (
            ${like}::text is null
            or title ilike ${like}
            or number ilike ${like}
            or bill_type ilike ${like}
            or (bill_type || number) ilike ${compact}
          )
          and (
            ${statusKey}::text is null
            or (${statusKey} = 'law' and latest_action_text ~* ${STATUS_SQL.law})
            or (${statusKey} = 'failed' and latest_action_text ~* ${STATUS_SQL.failed}
              and not latest_action_text ~* ${STATUS_SQL.law})
            or (${statusKey} = 'moving' and latest_action_text ~* ${STATUS_SQL.moving}
              and not latest_action_text ~* ${STATUS_SQL.law}
              and not latest_action_text ~* ${STATUS_SQL.failed})
            or (${statusKey} = 'committee' and latest_action_text ~* ${STATUS_SQL.committee}
              and not latest_action_text ~* ${STATUS_SQL.law}
              and not latest_action_text ~* ${STATUS_SQL.failed}
              and not latest_action_text ~* ${STATUS_SQL.moving})
          )
        order by latest_action_date desc nulls last, update_date desc nulls last, introduced_date desc nulls last, bill_type, number
        limit ${limit} offset ${offset}`;
      return rows.map(rowFrom);
    },
  };
}

export function memoryStore() {
  const bills = new Map();
  const sync = new Map();
  const key = (congress, type, number) => `${congress}|${String(type).toUpperCase()}|${number}`;

  return {
    async checkedAt(congress) {
      return sync.get(congress)?.checkedAt ?? null;
    },

    async markChecked(congress, now, { full = false } = {}) {
      const have = sync.get(congress) || {};
      sync.set(congress, {
        checkedAt: now,
        fullSyncedAt: full ? now : have.fullSyncedAt ?? null,
      });
    },

    async upsert(rows) {
      for (const r of rows) {
        const type = String(r.type).toUpperCase();
        bills.set(key(r.congress, type, r.number), {
          congress: r.congress,
          type,
          number: String(r.number),
          title: r.title || '',
          introducedDate: r.introducedDate || null,
          latestActionDate: r.latestActionDate || null,
          latestActionText: r.latestActionText || '',
          originChamber: r.originChamber || '',
          updateDate: r.updateDate || null,
          url: r.url || '',
        });
      }
      return rows.length;
    },

    async count(congress, filters = {}) {
      let n = 0;
      for (const row of bills.values()) {
        if (row.congress === congress && matchesFilters(row, filters)) n++;
      }
      return n;
    },

    async list(congress, { limit = 30, offset = 0, ...filters } = {}) {
      const rows = sortRows(
        [...bills.values()].filter((r) => r.congress === congress && matchesFilters(r, filters)),
      );
      return rows.slice(offset, offset + limit);
    },
  };
}
