// Shared dictionary for a group of devices (Supabase).
// Offline-first: everything is saved on the device first; changes wait in an "outbox" and are sent when online.
// Other devices' changes arrive live (Realtime) or on the next pull. The newest edit of a record wins.
// A silent follower (watch) only receives: it sends nothing, and the other members don't see it.
import * as db from './db.js';
import * as store from './store.js';
import { lsGet, lsSet, isOnline } from './util.js';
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

/* ---------- status for the screen ---------- */
const status = { state: 'idle', last: +lsGet('q:lastSync', '0') || 0, pending: 0, error: '' };
const listeners = new Set();
export const getStatus = () => ({ ...status });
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

/* ---------- outbox ---------- */
const key = (kind, id) => `${kind}|${id}`;
async function enqueue(kind, id, deleted) {
  if (isWatching()) return;
  await db.put('outbox', { id: key(kind, id), kind, rid: id, deleted: !!deleted, at: Date.now() });
  setStatus({ pending: (await db.getAll('outbox')).length });
}

/** Puts every local record in the outbox (used when a device starts or joins a group). */
async function enqueueAll() {
  const now = Date.now();
  const rows = [
    ...store.state.lessons.map(l => ({ id: key('lesson', l.id), kind: 'lesson', rid: l.id, deleted: false, at: now })),
    ...store.state.words.map(w => ({ id: key('word', w.id), kind: 'word', rid: w.id, deleted: false, at: now })),
    ...store.state.grammar.map(g => ({ id: key('grammar', g.id), kind: 'grammar', rid: g.id, deleted: false, at: now })),
    ...store.state.quizzes.map(q => ({ id: key('quiz', q.id), kind: 'quiz', rid: q.id, deleted: false, at: now })),
  ];
  await db.putMany('outbox', rows);
}

/* ---------- push / pull ---------- */
async function clearOutbox() {
  await db.removeMany('outbox', (await db.getAll('outbox')).map(x => x.id));
  setStatus({ pending: 0 });
}

async function push(c, g) {
  if (g.watch) return;
  const queue = await db.getAll('outbox');
  setStatus({ pending: queue.length });
  if (!queue.length) return;
  const rows = [];
  const sent = [];
  for (const q of queue) {
    const data = q.deleted ? null : store.sharedRecord(q.kind, q.rid);
    if (!q.deleted && !data) continue;   // already gone locally: the delete entry follows
    rows.push({
      group_id: g.id, kind: q.kind, id: q.rid,
      data: data || {}, deleted: !!q.deleted,
      updated_at: q.deleted ? q.at : (store.localStamp(q.kind, q.rid) || q.at),
    });
    sent.push(q);
  }
  for (let i = 0; i < rows.length; i += 200) {
    const { error } = await c.from('items').upsert(rows.slice(i, i + 200), { onConflict: 'group_id,kind,id' });
    if (error) throw error;
  }
  await uploadFiles(c, g, rows.filter(r => r.kind === 'grammar' && !r.deleted));
  // remove what was sent, unless it changed again meanwhile
  const done = [];
  for (const q of sent) {
    const now = await db.get('outbox', q.id);
    if (now && now.at === q.at) done.push(q.id);
  }
  await db.removeMany('outbox', [...done, ...queue.filter(q => !sent.includes(q)).map(q => q.id)]);
  setStatus({ pending: (await db.getAll('outbox')).length });
}

async function pull(c, g) {
  // a few seconds of overlap so rows saved at the same moment are never skipped
  let cursor = lsGet(`q:cursor:${g.id}`, '1970-01-01T00:00:00Z');
  for (;;) {
    const since = new Date(new Date(cursor).getTime() - 5000).toISOString();
    const { data, error } = await c.from('items').select('kind,id,data,deleted,updated_at,server_at')
      .eq('group_id', g.id).gt('server_at', since).order('server_at', { ascending: true }).limit(PAGE);
    if (error) throw error;
    if (!data.length) break;
    const resend = await store.applyRemote(data);
    for (const [kind, id, deleted] of resend) await enqueue(kind, id, deleted);
    await downloadFiles(c, g, data.filter(r => r.kind === 'grammar' && !r.deleted));
    const last = data[data.length - 1].server_at;
    if (last === cursor) break;
    cursor = last;
    lsSet(`q:cursor:${g.id}`, cursor);
    if (data.length < PAGE) break;
  }
}

/* ---------- grammar attachments (Supabase Storage) ---------- */
function uploadedSet() { try { return new Set(JSON.parse(lsGet('q:uploaded', '[]'))); } catch { return new Set(); } }
async function uploadFiles(c, g, rows) {
  const done = uploadedSet();
  for (const r of rows) {
    for (const f of r.data.files || []) {
      if (done.has(f.id)) continue;
      const m = await store.getMedia(f.id);
      if (!m?.blob) continue;
      const { error } = await c.storage.from('files').upload(`${g.id}/${f.id}`, m.blob, { contentType: f.type || 'application/octet-stream', upsert: false });
      if (!error || /exists|duplicate/i.test(error.message || '')) done.add(f.id);
    }
  }
  lsSet('q:uploaded', JSON.stringify([...done]));
}
async function downloadFiles(c, g, rows) {
  for (const r of rows) {
    for (const f of r.data.files || []) {
      if ((await store.getMedia(f.id))?.blob) continue;
      const { data, error } = await c.storage.from('files').download(`${g.id}/${f.id}`);
      if (!error && data) await store.putMedia(f.id, data, { name: f.name, type: f.type });
    }
  }
}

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
    await pull(c, g);
    await push(c, g);        // anything the pull asked to send back
    const now = Date.now();
    lsSet('q:lastSync', String(now));
    setStatus({ state: 'idle', last: now });
    listen(c, g);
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
  // every local change is queued; it is sent shortly after (or as soon as the device is online)
  store.onLocalChange((kind, id, deleted) => {
    if (!group() || isWatching()) return;
    enqueue(kind, id, deleted).then(soon);
  });
  window.addEventListener('online', () => syncNow());
  window.addEventListener('offline', () => setStatus({ state: 'offline' }));
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') syncNow(); });
  setInterval(() => { if (group()) syncNow(); }, 60000);
  if (group()) {
    db.getAll('outbox').then(q => setStatus({ pending: q.length }));
    syncNow();
  }
}

/* ---------- groups ---------- */
/** watch: join as a silent follower (receives everything, sends nothing, not shown to the others). */
export async function createGroup(name, { watch = false } = {}) {
  const c = await client();
  const { data, error } = await c.rpc('create_group', { p_name: name, p_device: deviceName(), p_watch: !!watch });
  if (error) throw error;
  await enterGroup({ ...data, watch: !!watch });
  return data;
}

export async function joinGroup(code, { watch = false } = {}) {
  const c = await client();
  const { data, error } = await c.rpc('join_group', { p_code: String(code).trim().toUpperCase(), p_device: deviceName(), p_watch: !!watch });
  if (error) throw error;
  await enterGroup({ ...data, watch: !!watch });
  return data;
}

async function enterGroup(g) {
  unlisten();
  setGroup(g);
  lsSet(`q:cursor:${g.id}`, '1970-01-01T00:00:00Z');
  if (g.watch) await clearOutbox();
  else await enqueueAll();     // this device's words join the shared dictionary
  await syncNow();
}

export async function leaveGroup() {
  const g = group();
  if (!g) return;
  try {
    const c = await client();
    const { data } = await c.auth.getUser();
    await c.from('group_members').delete().eq('group_id', g.id).eq('user_id', data.user.id);
  } catch (e) { console.warn(e); }
  unlisten();
  setGroup(null);
  await clearOutbox();
  setStatus({ state: 'idle' });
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
