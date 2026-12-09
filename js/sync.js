// Shared dictionary for a group of devices (Supabase).
// Offline-first: everything is saved on the device first; each change is queued (in the same transaction as the
// change itself, see store.commit) and sent when online. Other devices' changes arrive live (Realtime) or on the
// next pull, page by page (js/pager.js). The newest edit of a record wins.
// A silent follower (watch) only receives: it sends nothing, and the other members don't see it.
//
// 1.2: the send queue and the attachment queues belong to one group (entries carry the group id), joining a
// group no longer sends this device's words unless the user says so, leaving reports failures instead of
// pretending, and grammar attachments are retried until they really are uploaded / downloaded.
import * as db from './db.js';
import * as store from './store.js';
import { lsGet, lsSet, isOnline, uid } from './util.js';
import { pullAll, parseCursor, afterFilter } from './pager.js';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js';

const LIB = new URL('../vendor/supabase/supabase.mjs', import.meta.url).href;
const PAGE = 500;

export const isConfigured = () => !!(SUPABASE_URL && SUPABASE_ANON_KEY);
/** The name shown on this device's quiz results (asked in the sync screen). */
export const myName = () => lsGet('q:me', '');
export const setMyName = n => lsSet('q:me', String(n || '').trim().slice(0, 40));

export function group() { try { return JSON.parse(lsGet('q:group', 'null')); } catch { return null; } }
const setGroup = g => lsSet('q:group', g ? JSON.stringify({ id: g.id, code: g.code, name: g.name, watch: !!g.watch }) : 'null');
/** True on the follower's device: it only receives. */
export const isWatching = () => !!group()?.watch;
const sameGroup = g => group()?.id === g.id;

/* ---------- status for the screen ---------- */
const status = { state: 'idle', last: +lsGet('q:lastSync', '0') || 0, pending: 0, error: '', files: { pending: 0, failed: 0 } };
const listeners = new Set();
export const getStatus = () => ({ ...status, files: { ...status.files } });
export function onStatus(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function setStatus(patch) { Object.assign(status, patch); listeners.forEach(fn => { try { fn(getStatus()); } catch { /* ignore */ } }); }

/* ---------- connection ---------- */
let sb = null;
let channel = null;
async function client() {
  if (!isConfigured()) throw new Error('not configured');
  if (!sb) {
    const { createClient } = await import(LIB);
    sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: true, autoRefreshToken: true, storageKey: 'qamoosi-auth' },
    });
  }
  const { data } = await sb.auth.getSession();
  if (!data.session) {
    // each device gets its own anonymous identity; joining a group is what grants access
    const { error } = await sb.auth.signInAnonymously();
    if (error) throw error;
  }
  return sb;
}

const deviceName = () => {
  const ua = navigator.userAgent;
  if (/Android/i.test(ua)) return 'Android';
  if (/iPhone|iPad/i.test(ua)) return 'iPhone';
  if (/Electron/i.test(ua)) return 'Windows app';
  if (/Windows/i.test(ua)) return 'Windows';
  return 'Browser';
};

/* ---------- send queue (outbox) ---------- */
const key = (kind, id) => `${kind}|${id}`;
// op: a fresh id for every queued change, so confirming an older send never removes a newer change
const entry = (g, kind, id, deleted) => ({ id: key(kind, id), kind, rid: id, deleted: !!deleted, op: uid('op'), g: g.id, at: Date.now() });
const mine = (q, g) => !q.g || q.g === g.id;     // entries of older versions had no group: they belong to the current one

async function refreshPending() {
  const g = group();
  const n = g ? (await db.getAll('outbox')).filter(q => mine(q, g)).length : 0;
  setStatus({ pending: n });
}

/** Puts every local record in the queue — only when the user chose to share this device's content. */
async function enqueueAll(g) {
  const all = [
    ...store.state.lessons.map(l => ['lesson', l.id]),
    ...store.state.words.map(w => ['word', w.id]),
    ...store.state.grammar.map(t => ['grammar', t.id]),
    ...store.state.quizzes.map(q => ['quiz', q.id]),
  ];
  await db.putMany('outbox', all.map(([k, id]) => entry(g, k, id, false)));
}
/** How much this device would share on joining (for the question shown to the user). */
export const localCounts = () => ({
  words: store.state.words.length, lessons: store.state.lessons.length,
  grammar: store.state.grammar.length, quizzes: store.state.quizzes.length,
});

/* ---------- push / pull ---------- */
async function push(c, g) {
  if (g.watch) return;
  const queue = (await db.getAll('outbox')).filter(q => mine(q, g));
  setStatus({ pending: queue.length });
  if (!queue.length) return;
  const rows = [];
  const sent = [];
  const empty = [];
  for (const q of queue) {
    const data = q.deleted ? null : store.sharedRecord(q.kind, q.rid);
    if (!q.deleted && !data) { empty.push(q); continue; }   // already gone locally: its delete entry follows
    rows.push({
      group_id: g.id, kind: q.kind, id: q.rid,
      data: data || {}, deleted: !!q.deleted,
      updated_at: q.deleted ? q.at : (store.localStamp(q.kind, q.rid) || q.at),
    });
    sent.push(q);
  }
  for (let i = 0; i < rows.length; i += 200) {
    if (!sameGroup(g)) return;
    const { error } = await c.from('items').upsert(rows.slice(i, i + 200), { onConflict: 'group_id,kind,id' });
    if (error) throw error;
  }
  files.queueUploads(g, rows.filter(r => r.kind === 'grammar' && !r.deleted));
  // remove what was sent — unless it changed again meanwhile (a new op id)
  const done = [];
  for (const q of [...sent, ...empty]) {
    const now = await db.get('outbox', q.id);
    if (now && now.op === q.op && now.at === q.at) done.push(q.id);
  }
  await db.removeMany('outbox', done);
  await refreshPending();
}

async function pull(c, g) {
  const ckey = `q:cursor:${g.id}`;
  const fetchPage = async (k, size) => {
    let q = c.from('items').select('kind,id,data,deleted,updated_at,server_at').eq('group_id', g.id);
    q = k.kind === '' ? q.gte('server_at', k.at) : q.or(afterFilter(k));
    const { data, error } = await q.order('server_at', { ascending: true }).order('kind', { ascending: true }).order('id', { ascending: true }).limit(size);
    if (error) throw error;
    return data;
  };
  const apply = async rows => {
    const resend = await store.applyRemote(rows);   // saved on the device before the cursor moves
    if (resend.length && !g.watch) await db.putMany('outbox', resend.map(([kind, id, deleted]) => entry(g, kind, id, deleted)));
    files.queueDownloads(g, rows.filter(r => r.kind === 'grammar' && !r.deleted));
  };
  await pullAll({
    fetchPage, apply,
    // only the time is kept between pulls (the next pull restarts a few seconds before it anyway):
    // the same plain format as version 1.1, so going back to 1.1 keeps working
    save: async cur => { if (sameGroup(g)) lsSet(ckey, cur.at); },
    cursor: parseCursor(lsGet(ckey, '')),
    pageSize: PAGE,
    isCancelled: () => !sameGroup(g),          // the user left or switched group meanwhile
  });
}

/* ---------- grammar attachments (Supabase Storage) — kept in queues until really done ---------- */
const files = (() => {
  const KEY = 'q:files';
  const read = () => { try { return JSON.parse(lsGet(KEY, '{}')) || {}; } catch { return {}; } };
  const write = s => lsSet(KEY, JSON.stringify(s));
  const box = (s, g) => (s[g.id] ||= { up: {}, down: {}, done: {} });
  const wait = tries => Math.min(6 * 3600e3, 30e3 * 2 ** Math.min(tries, 10));   // 30 s, 1 min, 2 min … 6 h
  // files marked as uploaded by version 1.1 (no group in the key) count as done for the group in use
  (function migrate() {
    const old = lsGet('q:uploaded', '');
    const g = group();
    if (!old || !g) return;
    try { const s = read(); const b = box(s, g); for (const id of JSON.parse(old)) b.done[id] = 1; write(s); } catch { /* ignore */ }
    try { localStorage.removeItem('q:uploaded'); } catch { /* ignore */ }
  })();
  const count = g => {
    const b = g ? read()[g.id] : null;
    const list = b ? [...Object.values(b.up), ...Object.values(b.down)] : [];
    setStatus({ files: { pending: list.length, failed: list.filter(x => x.failed).length } });
  };
  return {
    count,
    queueUploads(g, rows) {
      const s = read(); const b = box(s, g);
      for (const r of rows) for (const f of r.data.files || []) if (!b.done[f.id] && !b.up[f.id]) b.up[f.id] = { tries: 0, next: 0, name: f.name };
      write(s); count(g);
    },
    queueDownloads(g, rows) {
      const s = read(); const b = box(s, g);
      for (const r of rows) for (const f of r.data.files || []) if (!b.down[f.id]) b.down[f.id] = { tries: 0, next: 0, name: f.name, type: f.type };
      write(s); count(g);
    },
    /** Retry now everything that failed (the «إعادة المحاولة» button). */
    retry(g) { const s = read(); const b = box(s, g); for (const q of [...Object.values(b.up), ...Object.values(b.down)]) { q.next = 0; q.failed = false; } write(s); count(g); },
    async run(c, g) {
      const s = read(); const b = box(s, g);
      const now = Date.now();
      const fail = (q, err) => { q.tries++; q.next = now + wait(q.tries); q.failed = q.tries >= 3; q.error = String(err?.message || err || '').slice(0, 120); };
      for (const [id, q] of Object.entries(b.up)) {
        if (q.next > now || !sameGroup(g)) continue;
        const m = await store.getMedia(id);
        if (!m?.blob) { delete b.up[id]; continue; }   // nothing on this device to send
        const path = `${g.id}/${id}`;
        const { error } = await c.storage.from('files').upload(path, m.blob, { contentType: m.type || 'application/octet-stream', upsert: false });
        if (!error) { delete b.up[id]; b.done[id] = 1; continue; }
        if (/exists|duplicate|409/i.test(`${error.message} ${error.statusCode || ''}`)) {
          // already there: accept it only if it is the same file (same size)
          const { data } = await c.storage.from('files').list(g.id, { search: id, limit: 1 });
          const size = data?.[0]?.metadata?.size;
          if (size === m.blob.size || size === undefined) { delete b.up[id]; b.done[id] = 1; } else fail(q, 'different file');
        } else fail(q, error);
      }
      for (const [id, q] of Object.entries(b.down)) {
        if (q.next > now || !sameGroup(g)) continue;
        if ((await store.getMedia(id))?.blob) { delete b.down[id]; continue; }
        const { data, error } = await c.storage.from('files').download(`${g.id}/${id}`);
        if (error || !data) { fail(q, error || 'missing'); continue; }   // e.g. not uploaded yet by its owner
        try { await store.putMedia(id, data, { name: q.name, type: q.type }); delete b.down[id]; } catch (e) { fail(q, e); }
      }
      write(s); count(g);
    },
  };
})();
export const retryFiles = () => { const g = group(); if (g) { files.retry(g); syncNow(); } };

/* ---------- running ---------- */
let running = false;
let again = false;
let timer = null;

export async function syncNow() {
  const g = group();
  if (!g || !isConfigured()) return;
  if (!isOnline()) { setStatus({ state: 'offline' }); return; }
  if (running) { again = true; return; }
  running = true;
  setStatus({ state: 'syncing', error: '' });
  try {
    const c = await client();
    await push(c, g);
    if (sameGroup(g)) await pull(c, g);
    if (sameGroup(g)) await push(c, g);        // anything the pull asked to send back
    if (sameGroup(g)) await files.run(c, g);
    if (sameGroup(g)) {
      const now = Date.now();
      lsSet('q:lastSync', String(now));
      setStatus({ state: 'idle', last: now });
      listen(c, g);
    }
  } catch (e) {
    console.warn('sync', e);
    setStatus({ state: isOnline() ? 'error' : 'offline', error: e.message || String(e) });
  } finally {
    running = false;
    if (again) { again = false; setTimeout(syncNow, 300); }
  }
}

const soon = () => { clearTimeout(timer); timer = setTimeout(syncNow, 1500); };

function listen(c, g) {
  if (channel) return;
  channel = c.channel(`items-${g.id}`)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'items', filter: `group_id=eq.${g.id}` }, () => soon())
    .subscribe();
}
function unlisten() { if (channel && sb) sb.removeChannel(channel); channel = null; }

let started = false;
export function start() {
  if (started) return;
  started = true;
  // the store asks for a queue entry with every change it saves (same transaction), then tells us to send soon
  store.onQueue((kind, id, deleted) => {
    const g = group();
    return g && !g.watch ? entry(g, kind, id, deleted) : null;
  });
  store.onLocalChange(() => { if (group()) { refreshPending(); soon(); } });
  window.addEventListener('online', () => syncNow());
  window.addEventListener('offline', () => setStatus({ state: 'offline' }));
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') syncNow(); });
  setInterval(() => { if (group()) syncNow(); }, 60000);
  if (group()) { refreshPending(); files.count(group()); syncNow(); }
}

/** Tests only: talk to a stand-in server instead of Supabase. The app never calls this. */
export function _useClient(fake) { sb = fake; channel = null; }

/* ---------- groups ---------- */
/**
 * watch: join as a silent follower (receives everything, sends nothing, not shown to the others).
 * share: also send what is already on this device (the user is asked first; default: no).
 */
export async function createGroup(name, { watch = false, share = false } = {}) {
  const c = await client();
  const { data, error } = await c.rpc('create_group', { p_name: name, p_device: deviceName(), p_watch: !!watch });
  if (error) throw error;
  await enterGroup({ ...data, watch: !!watch }, share);
  return data;
}

export async function joinGroup(code, { watch = false, share = false } = {}) {
  const c = await client();
  const { data, error } = await c.rpc('join_group', { p_code: String(code).trim().toUpperCase(), p_device: deviceName(), p_watch: !!watch });
  if (error) throw error;
  await enterGroup({ ...data, watch: !!watch }, share);
  return data;
}

async function enterGroup(g, share) {
  unlisten();
  setGroup(g);
  try { localStorage.removeItem(`q:cursor:${g.id}`); } catch { /* ignore */ }   // pull everything from the start
  if (!g.watch && share) await enqueueAll(g);   // this device's words join the shared dictionary — only if asked
  await refreshPending();
  files.count(g);
  await syncNow();
}

/**
 * Leaves the group on the server. Throws when that fails (offline, server error): the device then stays in the
 * group, so nothing is shown as done that wasn't. Changes not sent yet stay queued under that group.
 */
export async function leaveGroup() {
  const g = group();
  if (!g) return;
  if (!isOnline()) throw Object.assign(new Error('offline'), { kind: 'offline' });
  const c = await client();
  if (!g.watch && status.pending) await syncNow();    // send what is waiting first
  const { data } = await c.auth.getUser();
  const { error } = await c.from('group_members').delete().eq('group_id', g.id).eq('user_id', data.user.id);
  if (error) throw error;
  unlisten();
  setGroup(null);
  setStatus({ state: 'idle', pending: 0, files: { pending: 0, failed: 0 } });
}

/** The devices that share the dictionary (silent followers are never counted). */
export async function memberCount() {
  const g = group();
  if (!g) return 0;
  try {
    const c = await client();
    const { count } = await c.from('group_members').select('user_id', { count: 'exact', head: true }).eq('group_id', g.id).eq('watch', false);
    return count || 0;
  } catch { return 0; }
}
