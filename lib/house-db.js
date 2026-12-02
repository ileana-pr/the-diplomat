// where house roll calls are remembered between visits.
// postgres when DATABASE_URL is set. memory otherwise, which lasts until the program stops.
import { neon } from '@neondatabase/serverless';

// a vote being downloaded is left alone by other visits for this long.
const CLAIM_MS = 2 * 60 * 1000;

// tests never touch the real database.
export function usingDatabase() {
  return Boolean(process.env.DATABASE_URL && !process.env.NODE_TEST_CONTEXT);
}

let store;
export function houseStore() {
  if (!store) store = usingDatabase() ? dbStore(neon(process.env.DATABASE_URL)) : memoryStore();
  return store;
}

export function resetHouseStore() {
  store = undefined;
}

function dbStore(sql) {
  return {
    async listCheckedAt(year) {
      const rows = await sql`select list_checked_at from house_years where year = ${year}`;
      return rows[0]?.list_checked_at ? +new Date(rows[0].list_checked_at) : null;
    },

    // ensure roll numbers 1..max exist. new numbers start with no file.
    async saveCatalog(year, max, now) {
      if (max < 1) {
        await sql`insert into house_years (year, highest_known, list_checked_at)
          values (${year}::int, 0, ${new Date(now)}::timestamptz)
          on conflict (year) do update set list_checked_at = excluded.list_checked_at`;
        return;
      }
      await sql.transaction([
        sql`insert into house_votes (year, number)
            select ${year}::int, n from generate_series(1, ${max}::int) as n
            on conflict (year, number) do nothing`,
        sql`insert into house_years (year, highest_known, list_checked_at)
            values (${year}::int, ${max}::int, ${new Date(now)}::timestamptz)
            on conflict (year) do update set
              highest_known = greatest(house_years.highest_known, excluded.highest_known),
              list_checked_at = excluded.list_checked_at`,
      ]);
    },

    // rolls with no file yet, and that nobody is downloading.
    async pending(year, now) {
      const rows = await sql`select number from house_votes
        where year = ${year} and file_mark is null
          and (claimed_at is null or claimed_at < ${new Date(now - CLAIM_MS)}::timestamptz)`;
      return rows.map((r) => ({ number: r.number, fileMark: null }));
    },

    async claim(year, numbers, now) {
      if (!numbers.length) return [];
      const rows = await sql`update house_votes set claimed_at = ${new Date(now)}::timestamptz
        where year = ${year} and number = any(${numbers}::int[])
          and file_mark is null
          and (claimed_at is null or claimed_at < ${new Date(now - CLAIM_MS)}::timestamptz)
        returning number`;
      return rows.map((r) => r.number);
    },

    async saveVote(year, vote, mark = 'ok') {
      await sql.transaction([
        sql`insert into house_votes (year, number, vote_date, question, result, bill, title, yeas, nays, file_mark)
            values (${year}::int, ${vote.number}::int, ${vote.date}::timestamptz, ${vote.question}, ${vote.result},
              ${vote.bill}, ${vote.title}, ${vote.yeas}::int, ${vote.nays}::int, ${mark})
            on conflict (year, number) do update set
              vote_date = excluded.vote_date, question = excluded.question, result = excluded.result, bill = excluded.bill,
              title = excluded.title, yeas = excluded.yeas, nays = excluded.nays, file_mark = excluded.file_mark, claimed_at = null`,
        sql`delete from house_positions where year = ${year} and number = ${vote.number}`,
        sql`insert into house_positions (year, number, bioguide_id, state, last_name, vote_cast)
            select ${year}::int, ${vote.number}::int, m.bioguide, m.state, m."lastName", m."cast"
            from jsonb_to_recordset(${JSON.stringify(vote.members)}::jsonb)
              as m(bioguide text, state text, "lastName" text, "cast" text)
            on conflict do nothing`,
      ]);
    },

    async savedNumbers(year) {
      const rows = await sql`select number from house_votes where year = ${year} and file_mark is not null`;
      return rows.map((r) => r.number);
    },

    // every downloaded roll call, with only this state's representatives.
    async votesFor(year, state) {
      const rows = await sql`select v.number, v.vote_date, v.question, v.result, v.bill, v.title, v.yeas, v.nays,
          coalesce(
            json_agg(json_build_object('bioguide', p.bioguide_id, 'state', p.state, 'lastName', p.last_name, 'cast', p.vote_cast))
              filter (where p.bioguide_id is not null),
            '[]'::json) as members
        from house_votes v
        left join house_positions p
          on p.year = v.year and p.number = v.number and p.state = ${state}
        where v.year = ${year} and v.file_mark is not null
        group by v.year, v.number
        order by v.number desc`;
      return rows.map((r) => ({
        number: r.number,
        date: r.vote_date ? new Date(r.vote_date).toISOString() : null,
        question: r.question,
        result: r.result,
        bill: r.bill,
        title: r.title,
        yeas: r.yeas,
        nays: r.nays,
        members: r.members,
      }));
    },
  };
}

// the same answers as the database, kept in this program's memory.
export function memoryStore() {
  const years = new Map();
  const at = (year) => {
    if (!years.has(year)) years.set(year, { checkedAt: null, highest: 0, votes: new Map() });
    return years.get(year);
  };
  const open = (row, now) => row.fileMark == null && !(row.claimedAt && now - row.claimedAt < CLAIM_MS);

  return {
    async listCheckedAt(year) {
      return at(year).checkedAt;
    },

    async saveCatalog(year, max, now) {
      const y = at(year);
      for (let n = 1; n <= max; n++) {
        if (!y.votes.has(n)) y.votes.set(n, { number: n, fileMark: null, claimedAt: null, members: [] });
      }
      y.highest = Math.max(y.highest, max);
      y.checkedAt = now;
    },

    async pending(year, now) {
      return [...at(year).votes.values()]
        .filter((row) => open(row, now))
        .map((row) => ({ number: row.number, fileMark: row.fileMark }));
    },

    async claim(year, numbers, now) {
      const { votes } = at(year);
      const got = [];
      for (const n of numbers) {
        const row = votes.get(n);
        if (!row || !open(row, now)) continue;
        row.claimedAt = now;
        got.push(n);
      }
      return got;
    },

    async saveVote(year, vote, mark = 'ok') {
      const { votes } = at(year);
      votes.set(vote.number, { ...vote, fileMark: mark, claimedAt: null });
    },

    async savedNumbers(year) {
      return [...at(year).votes.values()].filter((row) => row.fileMark != null).map((row) => row.number);
    },

    async votesFor(year, state) {
      return [...at(year).votes.values()]
        .filter((row) => row.fileMark != null)
        .sort((a, b) => b.number - a.number)
        .map((row) => ({
          number: row.number,
          date: row.date,
          question: row.question,
          result: row.result,
          bill: row.bill,
          title: row.title,
          yeas: row.yeas,
          nays: row.nays,
          members: (row.members || []).filter((m) => m.state === state),
        }));
    },
  };
}
