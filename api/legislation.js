// vercel calls this file for /api/legislation. `npm start` uses server.js, which calls the same function.
import { listLegislation } from '../lib/bills.js';

export const maxDuration = 60;

export async function handleLegislation(query = {}) {
  try {
    const body = await listLegislation({
      congress: query.congress ? +query.congress : undefined,
      limit: query.limit,
      offset: query.offset,
      chamber: query.chamber || '',
      measure: query.measure || '',
      since: query.since || '',
      status: query.status || '',
      q: query.q || '',
    });
    return { status: 200, body };
  } catch (e) {
    console.error(e);
    return { status: 502, body: { error: `Couldn't load legislation: ${e.message}` } };
  }
}

function paramsFrom(req) {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    return Object.fromEntries(url.searchParams.entries());
  } catch {
    return req.query || {};
  }
}

export default async function handler(req, res) {
  const { status, body } = await handleLegislation(paramsFrom(req));
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}
