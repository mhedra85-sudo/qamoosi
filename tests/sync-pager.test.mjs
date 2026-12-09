// Pulling the group's changes page by page — on a real PostgreSQL (PGlite).
// Run from the folder above the project:  node --test qamoosi/tests/sync-pager.test.mjs
// The first test runs the OLD pull (before 1.2) to show the bug; the rest prove the new pager.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { pullAll, parseCursor, cursorText, micros } from '../js/pager.js';

const ISO = `to_char(server_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"+00:00"')`;

async function server() {
  const db = await PGlite.create();
  await db.exec(`create table items (kind text not null, id text not null, data jsonb, server_at timestamptz not null, primary key (kind, id))`);
  await db.exec(`create index on items (server_at, kind, id)`);
  // rows: [kind, id, server_at (ISO or ms number)]
  const put = async rows => {
    for (let i = 0; i < rows.length; i += 500) {
      const part = rows.slice(i, i + 500);
      const vals = part.map((_, j) => `($${j * 4 + 1}, $${j * 4 + 2}, $${j * 4 + 3}::jsonb, $${j * 4 + 4}::timestamptz)`).join(',');
      const params = part.flatMap(([k, id, at, data]) => [k, id, JSON.stringify(data ?? { v: 1 }), typeof at === 'number' ? new Date(at).toISOString() : at]);
      await db.query(`insert into items (kind, id, data, server_at) values ${vals}
        on conflict (kind, id) do update set data = excluded.data, server_at = excluded.server_at`, params);
    }
  };
  // the same query the app sends through PostgREST (see afterFilter in js/pager.js)
  const fetchPage = async (key, size) => (await db.query(key.kind === ''
    ? `select kind, id, data, ${ISO} as server_at from items where server_at >= $1 order by server_at, kind, id limit $2`
    : `select kind, id, data, ${ISO} as server_at from items
       where server_at > $1 or (server_at = $1 and kind > $2) or (server_at = $1 and kind = $2 and id > $3)
       order by server_at, kind, id limit $4`,
  key.kind === '' ? [key.at, size] : [key.at, key.kind, key.id, size])).rows;
  // the old app's query: server_at > since, ordered by server_at only
  const fetchSince = async (since, size) => (await db.query(
    `select kind, id, data, ${ISO} as server_at from items where server_at > $1 order by server_at limit $2`, [since, size])).rows;
  return { db, put, fetchPage, fetchSince };
}

/** A device: what it has saved, how many times rows were applied, and its saved cursor. */
function device() {
  const rows = new Map();
  let applied = 0;
  let raw = null;
  return {
    rows,
    get applied() { return applied; },
    get cursor() { return parseCursor(raw); },
    apply: async list => { for (const r of list) { rows.set(`${r.kind}|${r.id}`, r); applied++; } },
    save: async c => { raw = cursorText(c); },
  };
}

const T0 = Date.parse('2026-12-08T10:00:00Z');
const many = (n, at, kind = 'word', from = 0) => Array.from({ length: n }, (_, i) => [kind, `w${String(from + i).padStart(6, '0')}`, at]);

// the pull of version 1.1 (kept here only to show the bug)
async function legacyPull(fetchSince, apply) {
  let cursor = '1970-01-01T00:00:00Z';
  for (let guard = 0; guard < 1000; guard++) {
    const since = new Date(new Date(cursor).getTime() - 5000).toISOString();
    const data = await fetchSince(since, 500);
    if (!data.length) break;
    await apply(data);
    const last = data[data.length - 1].server_at;
    if (last === cursor) break;
    cursor = last;
    if (data.length < 500) break;
  }
}

test('BUG in 1.1: more than 500 changes within 5 seconds → the rest never arrive', async () => {
  const s = await server();
  await s.put(Array.from({ length: 600 }, (_, i) => ['word', `w${i}`, T0 + i * 3]));   // 600 rows in 1.8 s (one big import)
  const d = device();
  await legacyPull(s.fetchSince, d.apply);
  await legacyPull(s.fetchSince, d.apply);   // and the next sync doesn't fix it either
  assert.ok(d.rows.size < 600, `old pull got ${d.rows.size} of 600`);
  console.log(`  old pull: ${d.rows.size} of 600 rows arrived`);
});

for (const n of [600, 1500, 10000]) {
  test(`new pull: ${n} rows, many sharing the exact same server time, all arrive once`, async () => {
    const s = await server();
    // blocks of 700 rows with an identical timestamp (ties), the blocks 1 ms apart
    const rows = [];
    for (let i = 0; i < n; i++) rows.push(['word', `w${String(i).padStart(6, '0')}`, T0 + Math.floor(i / 700)]);
    await s.put(rows);
    const d = device();
    const r = await pullAll({ fetchPage: s.fetchPage, apply: d.apply, save: d.save, cursor: d.cursor });
    assert.equal(d.rows.size, n);
    assert.equal(d.applied, n, 'no row applied twice in one pull');
    assert.equal(r.pages, Math.ceil(n / 500));
    // a second pull only re-reads the 5-second window and ends
    const before = d.applied;
    const r2 = await pullAll({ fetchPage: s.fetchPage, apply: d.apply, save: d.save, cursor: d.cursor });
    assert.equal(d.rows.size, n);
    assert.ok(r2.pages <= Math.ceil(n / 500) + 1 && d.applied - before <= n, 'second pull ends (no loop)');
  });
}

test('ties: 1500 rows with ONE identical timestamp, mixed kinds', async () => {
  const s = await server();
  const at = '2026-12-08T10:00:00.123456+00:00';
  await s.put([...many(700, at, 'word'), ...many(500, at, 'lesson'), ...many(300, at, 'quiz')]);
  const d = device();
  await pullAll({ fetchPage: s.fetchPage, apply: d.apply, save: d.save, cursor: d.cursor });
  assert.equal(d.rows.size, 1500);
  assert.equal(d.applied, 1500);
});

test('changes arriving during the pull are all received (now or on the next pull)', async () => {
  const s = await server();
  await s.put(many(1200, T0));
  const d = device();
  let page = 0;
  const fetchPage = async (key, size) => {
    page++;
    if (page === 2) {
      await s.put(many(300, T0 + 2000, 'word', 5000));                 // new words saved by another device
      await s.put([['word', 'w000003', T0 + 2500, { v: 2 }]]);          // and an edit to a word already received
    }
    return s.fetchPage(key, size);
  };
  await pullAll({ fetchPage, apply: d.apply, save: d.save, cursor: d.cursor });
  await pullAll({ fetchPage: s.fetchPage, apply: d.apply, save: d.save, cursor: d.cursor });
  assert.equal(d.rows.size, 1500);
  assert.deepEqual(d.rows.get('word|w000003').data, { v: 2 }, 'the newer edit wins');
});

test('interrupted pull (save fails on page 3) resumes from the last saved page, nothing lost', async () => {
  const s = await server();
  await s.put(many(1700, T0));
  const d = device();
  let calls = 0;
  const failing = async list => { if (++calls === 3) throw new Error('disk full'); return d.apply(list); };
  await assert.rejects(pullAll({ fetchPage: s.fetchPage, apply: failing, save: d.save, cursor: d.cursor }), /disk full/);
  assert.equal(d.rows.size, 1000, 'two pages saved before the failure');
  await pullAll({ fetchPage: s.fetchPage, apply: d.apply, save: d.save, cursor: d.cursor });
  assert.equal(d.rows.size, 1700);
});

test('a row committed late inside the overlap window is still picked up', async () => {
  const s = await server();
  await s.put(many(10, T0));
  const d = device();
  await pullAll({ fetchPage: s.fetchPage, apply: d.apply, save: d.save, cursor: d.cursor });
  // stamped 3 s before the newest row the device has seen, but visible only now
  await s.put([['word', 'late', T0 - 3000]]);
  await pullAll({ fetchPage: s.fetchPage, apply: d.apply, save: d.save, cursor: d.cursor });
  assert.ok(d.rows.has('word|late'));
});

test('cursor from version 1.1 (a plain time string) still works', async () => {
  const c = parseCursor('2026-12-08T10:00:00.5+00:00');
  assert.equal(c.at, '2026-12-08T10:00:00.5+00:00');
  assert.equal(c.kind, '');
  assert.ok(micros('2026-12-08T10:00:00.000001+00:00') > micros('2026-12-08T10:00:00Z'));
});

test('a server that does not keep its order makes the pull stop with an error, not loop', async () => {
  const stuck = async () => [{ kind: 'word', id: 'a', server_at: '2026-12-08T10:00:00+00:00' }];
  const d = device();
  await assert.rejects(pullAll({ fetchPage: stuck, apply: d.apply, save: d.save, cursor: { at: '2026-12-08T10:00:00+00:00', kind: 'word', id: 'a' }, pageSize: 1 }), /did not advance/);
});
