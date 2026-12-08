// IndexedDB storage with a localStorage fallback.
const DB_NAME = 'qamoosi';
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

export async function putMany(store, items) {
  if (!items.length) return;
  if (useLS) {
    if (BINARY.has(store)) return;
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
