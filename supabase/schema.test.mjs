// Tests schema.sql on a real PostgreSQL (PGlite) with a small Supabase stand-in.
// Run: node --test qamoosi/supabase/schema.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

const SHIM = `
create role anon nologin;
create role authenticated nologin;
create schema auth;
create function auth.uid() returns uuid language sql stable as $$
  select nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', '')::uuid
$$;
grant usage on schema auth to anon, authenticated;
grant execute on function auth.uid() to anon, authenticated;
grant usage on schema public to anon, authenticated;
create schema storage;
create table storage.buckets (id text primary key, name text not null, public boolean default false);
create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text references storage.buckets (id), name text);
create function storage.foldername(name text) returns text[] language sql immutable as $$ select string_to_array(name, '/') $$;
alter table storage.objects enable row level security;
grant usage on schema storage to authenticated;
grant select, insert, update, delete on storage.objects to authenticated;
grant execute on function storage.foldername(text) to authenticated;
create publication supabase_realtime;
`;

async function setup(schemaFile = './schema.sql') {
  const db = await PGlite.create({ extensions: { pgcrypto } });
  await db.exec(SHIM);
  const schema = await readFile(new URL(schemaFile, import.meta.url), 'utf8');
  await db.exec(schema);
  await db.exec(schema);   // "safe to re-run": it is applied again on a live project after every change
  // Supabase grants table privileges to these roles by default
  // (table grants come from schema.sql itself)
  const as = async (uid, fn) => {
    await db.query(`select set_config('request.jwt.claims', $1, false)`, [JSON.stringify({ sub: uid, role: 'authenticated' })]);
    await db.exec('set role authenticated');
    try { return await fn(); } finally { await db.exec('reset role'); await db.query(`select set_config('request.jwt.claims', '', false)`); }
  };
  const q = async (sql, params = []) => (await db.query(sql, params)).rows;
  return { db, as, q };
}

const word = (id, en, t) => JSON.stringify({ id, en, ar: ['x'], updatedAt: t });

test('create, join, share, newest edit wins, tombstones, privacy', async () => {
  const { as, q } = await setup();
  const [A, B, C] = [randomUUID(), randomUUID(), randomUUID()];

  const g = (await as(A, () => q(`select * from public.create_group('الصف الثالث', 'PC')`)))[0];
  assert.match(g.code, /^[A-HJ-NP-Z2-9]{6}$/);

  await assert.rejects(as(B, () => q(`select public.join_group('ZZZZZZ')`)), /code not found/);
  const joined = (await as(B, () => q(`select * from public.join_group($1, 'phone')`, [g.code.toLowerCase()])))[0];
  assert.equal(joined.id, g.id);

  // A adds a word, B sees it
  await as(A, () => q(`insert into public.items (group_id, kind, id, data, updated_at) values ($1, 'word', 'w1', $2, 1000)`, [g.id, word('w1', 'apple', 1000)]));
  const seenByB = await as(B, () => q(`select id, data->>'en' as en from public.items where group_id = $1`, [g.id]));
  assert.deepEqual(seenByB, [{ id: 'w1', en: 'apple' }]);

  // C is not a member: sees nothing, cannot write
  assert.equal((await as(C, () => q(`select * from public.items`))).length, 0);
  await assert.rejects(as(C, () => q(`insert into public.items (group_id, kind, id, data, updated_at) values ($1, 'word', 'w2', '{}', 1)`, [g.id])));
  assert.equal((await as(C, () => q(`select * from public.groups`))).length, 0);

  // B edits with a newer clock: applied
  const up = `insert into public.items (group_id, kind, id, data, updated_at) values ($1, 'word', 'w1', $2, $3)
              on conflict (group_id, kind, id) do update set data = excluded.data, updated_at = excluded.updated_at, deleted = excluded.deleted`;
  await as(B, () => q(up, [g.id, word('w1', 'apples', 2000), 2000]));
  // a late, older edit from A: ignored
  await as(A, () => q(up, [g.id, word('w1', 'appel', 1500), 1500]));
  const row = (await as(A, () => q(`select data->>'en' as en, updated_at, updated_by from public.items where id = 'w1'`)))[0];
  assert.equal(row.en, 'apples');
  assert.equal(Number(row.updated_at), 2000);
  assert.equal(row.updated_by, B);

  // quiz results are shared too (the follower sees the learner's scores); unknown kinds are refused
  await as(B, () => q(`insert into public.items (group_id, kind, id, data, updated_at) values ($1, 'quiz', 'q1', $2, 2500)`,
    [g.id, JSON.stringify({ score: 8, total: 10, by: 'Mona' })]));
  const quiz = (await as(A, () => q(`select data->>'by' as by, (data->>'score')::int as score from public.items where kind = 'quiz'`)))[0];
  assert.deepEqual(quiz, { by: 'Mona', score: 8 });
  await assert.rejects(as(A, () => q(`insert into public.items (group_id, kind, id, data, updated_at) values ($1, 'other', 'x', '{}', 1)`, [g.id])), /items_kind_check/);

  // delete = tombstone that everyone receives
  await as(A, () => q(`update public.items set deleted = true, updated_at = 3000 where id = 'w1'`));
  assert.equal((await as(B, () => q(`select deleted from public.items where id = 'w1'`)))[0].deleted, true);
  // a real DELETE is not allowed (no policy): the row stays, so other devices still learn it was deleted
  await assert.rejects(as(A, () => q(`delete from public.items where id = 'w1'`)), /permission denied/);
  assert.equal((await as(A, () => q(`select count(*)::int as n from public.items where id = 'w1'`)))[0].n, 1);
});

test('silent follower: sees everything, writes nothing, hidden from the others', async () => {
  const { as, q } = await setup();
  const [L1, L2, W, W2] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const devices = uid => as(uid, () => q(`select user_id from public.group_members`)).then(r => r.map(x => x.user_id).sort());

  // the learner's laptop creates the group, the phone joins, the follower joins silently
  const g = (await as(L1, () => q(`select * from public.create_group('منى', 'laptop')`)))[0];
  await as(L2, () => q(`select public.join_group($1, 'phone')`, [g.code]));
  await as(W, () => q(`select public.join_group($1, 'PC', true)`, [g.code]));

  // the learner's devices see only each other; the follower sees them and itself
  assert.deepEqual(await devices(L1), [L1, L2].sort());
  assert.deepEqual(await devices(L2), [L1, L2].sort());
  assert.deepEqual(await devices(W), [L1, L2, W].sort());

  // the follower reads words and quiz results
  await as(L2, () => q(`insert into public.items (group_id, kind, id, data, updated_at) values ($1, 'word', 'w1', $2, 1000)`, [g.id, word('w1', 'apple', 1000)]));
  await as(L1, () => q(`insert into public.items (group_id, kind, id, data, updated_at) values ($1, 'quiz', 'q1', '{"score":9,"total":10,"by":"منى"}', 1100)`, [g.id]));
  assert.deepEqual((await as(W, () => q(`select kind, id from public.items order by id`))), [{ kind: 'quiz', id: 'q1' }, { kind: 'word', id: 'w1' }]);
  assert.equal((await as(W, () => q(`select * from public.groups`))).length, 1);

  // …but cannot add, edit, delete or upload anything
  await assert.rejects(as(W, () => q(`insert into public.items (group_id, kind, id, data, updated_at) values ($1, 'word', 'w2', '{}', 2000)`, [g.id])), /row-level security/);
  await as(W, () => q(`update public.items set data = '{"en":"x"}', updated_at = 9999 where id = 'w1'`));
  assert.equal((await as(L1, () => q(`select data->>'en' as en from public.items where id = 'w1'`)))[0].en, 'apple');
  await assert.rejects(as(W, () => q(`insert into storage.objects (bucket_id, name) values ('files', $1)`, [`${g.id}/f1`])));
  await as(L1, () => q(`insert into storage.objects (bucket_id, name) values ('files', $1)`, [`${g.id}/f1`]));
  assert.equal((await as(W, () => q(`select name from storage.objects`))).length, 1);

  // the follower can also create the group silently and hand out the code
  const g2 = (await as(W2, () => q(`select * from public.create_group('g2', 'PC', true)`)))[0];
  await as(L1, () => q(`select public.join_group($1, 'laptop')`, [g2.code]));
  assert.deepEqual((await as(L1, () => q(`select user_id from public.group_members where group_id = $1`, [g2.id]))).map(r => r.user_id), [L1]);
  await assert.rejects(as(W2, () => q(`insert into public.items (group_id, kind, id, data, updated_at) values ($1, 'word', 'w9', '{}', 1)`, [g2.id])));

  // leaving the group works for the follower too
  await as(W, () => q(`delete from public.group_members where user_id = $1`, [W]));
  assert.equal((await as(W, () => q(`select * from public.items`))).length, 0);
});

test('anonymous visitors cannot create groups; files follow membership', async () => {
  const { db, as, q } = await setup();
  await db.exec('set role anon');
  await assert.rejects(db.query(`select public.create_group('x')`), /permission denied/);
  await db.exec('reset role');

  const [A, C] = [randomUUID(), randomUUID()];
  const g = (await as(A, () => q(`select * from public.create_group('g')`)))[0];
  await as(A, () => q(`insert into storage.objects (bucket_id, name) values ('files', $1)`, [`${g.id}/f1`]));
  assert.equal((await as(A, () => q(`select name from storage.objects`))).length, 1);
  assert.equal((await as(C, () => q(`select name from storage.objects`))).length, 0);
  await assert.rejects(as(C, () => q(`insert into storage.objects (bucket_id, name) values ('files', $1)`, [`${g.id}/f2`])));
});

/* ---------------- 1.2: device clocks and quiz results ---------------- */
const nowMs = () => Date.now();
const upsertSql = `insert into public.items (group_id, kind, id, data, updated_at) values ($1, $2, $3, $4, $5)
  on conflict (group_id, kind, id) do update set data = excluded.data, updated_at = excluded.updated_at, deleted = excluded.deleted`;

test('1.2: a time far in the future is brought back, so later edits still win', async () => {
  const { as, q } = await setup();
  const [A, B] = [randomUUID(), randomUUID()];
  const g = (await as(A, () => q(`select * from public.create_group('g', 'PC')`)))[0];
  await as(B, () => q(`select public.join_group($1)`, [g.code]));
  const year = 365 * 864e5;
  await as(A, () => q(upsertSql, [g.id, 'word', 'w1', word('w1', 'clock', 1), nowMs() + year]));   // A's clock is a year ahead
  const stored = Number((await as(A, () => q(`select updated_at from public.items where id = 'w1'`)))[0].updated_at);
  assert.ok(stored <= nowMs() + 600000, 'future time was stored');
  await as(B, () => q(upsertSql, [g.id, 'word', 'w1', word('w1', 'clocks', 2), nowMs() + 1000]));  // B edits a moment later
  assert.equal((await as(A, () => q(`select data->>'en' as en from public.items where id = 'w1'`)))[0].en, 'clocks');
  // a small difference (a few minutes ahead) is left alone
  const soon = nowMs() + 120000;
  await as(A, () => q(upsertSql, [g.id, 'word', 'w2', word('w2', 'x', 1), soon]));
  assert.equal(Number((await as(A, () => q(`select updated_at from public.items where id = 'w2'`)))[0].updated_at), soon);
});

test('1.2: a quiz result can only be changed or deleted by the device that made it', async () => {
  const { as, q } = await setup();
  const [A, B] = [randomUUID(), randomUUID()];
  const g = (await as(A, () => q(`select * from public.create_group('g', 'PC')`)))[0];
  await as(B, () => q(`select public.join_group($1)`, [g.code]));
  const res = s => JSON.stringify({ score: s, total: 10, by: 'Mona' });
  await as(B, () => q(upsertSql, [g.id, 'quiz', 'q1', res(6), nowMs()]));
  await as(A, () => q(upsertSql, [g.id, 'quiz', 'q1', res(10), nowMs() + 5000]));                 // A tries to change B's result
  await as(A, () => q(`update public.items set deleted = true, updated_at = $1 where id = 'q1'`, [nowMs() + 6000]));   // or delete it
  let row = (await as(A, () => q(`select (data->>'score')::int as score, deleted, updated_by from public.items where id = 'q1'`)))[0];
  assert.deepEqual([row.score, row.deleted, row.updated_by], [6, false, B]);
  await as(B, () => q(upsertSql, [g.id, 'quiz', 'q1', res(7), nowMs() + 7000]));                  // its maker can
  row = (await as(A, () => q(`select (data->>'score')::int as score from public.items where id = 'q1'`)))[0];
  assert.equal(row.score, 7);
  // words stay shared: anyone in the group edits them
  await as(B, () => q(upsertSql, [g.id, 'word', 'w1', word('w1', 'a', 1), nowMs()]));
  await as(A, () => q(upsertSql, [g.id, 'word', 'w1', word('w1', 'b', 2), nowMs() + 1000]));
  assert.equal((await as(B, () => q(`select data->>'en' as en from public.items where id = 'w1'`)))[0].en, 'b');
});
