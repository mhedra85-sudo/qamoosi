// Pulling the group's changes page by page with a stable cursor.
//
// Rows are read in the server's order (server_at, kind, id) and each page starts strictly after the last row
// of the page before, so rows that share the same server_at (a big import saves hundreds in the same second)
// are never skipped and a pull can never loop.
// A short overlap window is applied once, at the start of each pull, to catch rows that were committed a moment
// after their server_at was stamped. Re-reading a row is harmless (applyRemote keeps the newest edit).
// The cursor only moves after a page has been saved on the device, so an interrupted pull resumes safely.

export const OVERLAP_MS = 5000;
const EPOCH = '1970-01-01T00:00:00Z';

/** Microseconds since 1970 from a Postgres / ISO timestamp (keeps the microseconds Postgres sends). */
export function micros(ts) {
  const s = String(ts || EPOCH);
  const m = s.match(/\.(\d+)/);
  const frac = m ? (m[1] + '000000').slice(0, 6) : '000000';
  const ms = Date.parse(m ? s.replace(/\.\d+/, '') : s);
  if (Number.isNaN(ms)) return 0n;
  return BigInt(Math.floor(ms / 1000)) * 1000000n + BigInt(frac);
}

/** The saved cursor: { at, kind, id }. Older versions saved only the time as a string. */
export function parseCursor(raw) {
  if (!raw) return { at: EPOCH, kind: '', id: '' };
  try {
    const c = JSON.parse(raw);
    if (c && typeof c.at === 'string') return { at: c.at, kind: String(c.kind || ''), id: String(c.id || '') };
  } catch { /* an old plain timestamp */ }
  return { at: String(raw), kind: '', id: '' };
}
export const cursorText = c => JSON.stringify({ at: c.at, kind: c.kind || '', id: c.id || '' });

/** Where a pull starts: the saved time minus the overlap window (kind/id empty = from the very first row then). */
export function startKey(cursor) {
  const ms = Date.parse(String(cursor.at).replace(/\.(\d{3})\d*/, '.$1')) || 0;
  return { at: new Date(Math.max(0, ms - OVERLAP_MS)).toISOString(), kind: '', id: '' };
}

/**
 * Reads every page. fetchPage(key, size) must return rows ordered by (server_at, kind, id) that come after key
 * (key.kind === '' means: server_at >= key.at). apply(rows) must finish saving before it resolves.
 * save(cursor) stores the new cursor. Returns { cursor, pages, rows }.
 */
export async function pullAll({ fetchPage, apply, save, cursor, pageSize = 500, maxPages = 100000, isCancelled = () => false }) {
  let key = startKey(cursor);
  let saved = cursor;
  let pages = 0;
  let count = 0;
  for (; pages < maxPages; pages++) {
    if (isCancelled()) break;
    const rows = await fetchPage(key, pageSize);
    if (!rows.length) break;
    if (isCancelled()) break;
    await apply(rows);
    count += rows.length;
    const tail = rows[rows.length - 1];
    const next = { at: tail.server_at, kind: tail.kind, id: tail.id };
    // every page must move forward, or the server is not keeping its order: stop instead of looping
    const same = next.at === key.at && next.kind === key.kind && next.id === key.id;
    if (same || micros(next.at) < micros(key.at)) throw new Error('sync cursor did not advance');
    key = next;
    // never move the saved cursor backwards (the overlap window starts before it)
    if (micros(next.at) >= micros(saved.at)) { saved = next; await save(saved); }
    if (rows.length < pageSize) { pages++; break; }
  }
  return { cursor: saved, pages, rows: count };
}

/** PostgREST filter for "after this key" (values quoted, so dots, colons and dashes are safe). */
export function afterFilter(key) {
  const q = v => `"${String(v).replace(/(["\\])/g, '\\$1')}"`;
  const at = q(key.at);
  return `server_at.gt.${at},and(server_at.eq.${at},kind.gt.${q(key.kind)}),and(server_at.eq.${at},kind.eq.${q(key.kind)},id.gt.${q(key.id)})`;
}
