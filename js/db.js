// IndexedDB storage with a localStorage fallback.
let DB_NAME = 'qamoosi';   // the app's database — never renamed (tests use their own, see useDatabase)
const VERSION = 5;
// audio: recorded pronunciations · grammar: grammar topics · media: word pictures and grammar attachments
// outbox: local changes waiting to be sent to the shared group
const STORES = ['words', 'lessons', 'audio', 'grammar', 'media', 'outbox', 'quizzes'];   // quizzes: quiz results (shared with the group)
const BINARY = new Set(['audio', 'media']);     // never written to the localStorage fallback

let dbPromise = null;
let useLS = false;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) { reject(new Error('IndexedDB unavailable')); return; }
    const req = indexedDB.open(DB_NAME, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const s of STORES) if (!db.objectStoreNames.contains(s)) db.createObjectStore(s, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('IndexedDB blocked'));
  });
  return dbPromise;
}

const LS = {
  key: s => 'qamoosi:' + s,
  get(store) { try { return JSON.parse(localStorage.getItem(this.key(store)) || '[]'); } catch { return []; } },
  set(store, arr) { localStorage.setItem(this.key(store), JSON.stringify(arr)); },
};

/** Tests only: switch to another database (closes the open one). The app never calls this. */
export async function useDatabase(name) {
  if (dbPromise) { try { (await dbPromise).close(); } catch { /* not open */ } }
  dbPromise = null;
  useLS = false;
  DB_NAME = name;
}
/** Tests only: behave as if IndexedDB were unavailable. */
export const _forceFallback = on => { useLS = !!on; };

export async function init() {
  try { await openDB(); } catch { useLS = true; }
  try { await navigator.storage?.persist?.(); } catch { /* ignore */ }
}

function run(store, mode, fn) {
  return openDB().then(db => new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    let result;
    if (req) req.onsuccess = () => { result = req.result; };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  }));
}

export async function getAll(store) {
  if (useLS) return BINARY.has(store) ? [] : LS.get(store);
  return (await run(store, 'readonly', s => s.getAll())) || [];
}

export async function get(store, id) {
  if (useLS) return BINARY.has(store) ? undefined : LS.get(store).find(x => x.id === id);
  return run(store, 'readonly', s => s.get(id));
}

/** 'idb' normally; 'fallback' when IndexedDB could not be opened (private window, blocked or broken storage). */
export const mode = () => (useLS ? 'fallback' : 'idb');

/** Thrown when a file cannot be stored, so the app never reports a save that did not happen. */
export class StorageError extends Error {
  constructor(message = 'storage unavailable') { super(message); this.name = 'StorageError'; }
}

/**
 * Several writes in ONE transaction: all of them happen, or none (e.g. a word and its entry in the send queue).
 * ops: [{ store, put: record } | { store, del: id }]
 */
export async function batch(ops) {
  ops = ops.filter(Boolean);
  if (!ops.length) return;
  if (useLS) {
    if (ops.some(o => BINARY.has(o.store) && o.put)) throw new StorageError();
    for (const o of ops) {
      if (BINARY.has(o.store)) continue;
      const map = new Map(LS.get(o.store).map(x => [x.id, x]));
      if (o.put) map.set(o.put.id, o.put); else map.delete(o.del);
      LS.set(o.store, [...map.values()]);
    }
    return;
  }
  const stores = [...new Set(ops.map(o => o.store))];
  const db = await openDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(stores, 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new StorageError('write aborted'));
    try {
      for (const o of ops) { const s = tx.objectStore(o.store); if (o.put) s.put(o.put); else s.delete(o.del); }
    } catch (e) {
      // a record the database refuses: cancel the whole transaction, or the writes before it would be kept
      try { tx.abort(); } catch { /* already finished */ }
      reject(e);
    }
  });
}

export async function putMany(store, items) {
  if (!items.length) return;
  if (useLS) {
    if (BINARY.has(store)) throw new StorageError();   // files can't go to the small fallback storage
    const map = new Map(LS.get(store).map(x => [x.id, x]));
    items.forEach(i => map.set(i.id, i));
    LS.set(store, [...map.values()]);
    return;
  }
  await run(store, 'readwrite', s => { items.forEach(i => s.put(i)); });
}

export const put = (store, item) => putMany(store, [item]);

export async function removeMany(store, ids) {
  if (!ids.length) return;
  if (useLS) {
    const set = new Set(ids);
    LS.set(store, LS.get(store).filter(x => !set.has(x.id)));
    return;
  }
  await run(store, 'readwrite', s => { ids.forEach(id => s.delete(id)); });
}
