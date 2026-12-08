// Human pronunciation: real recordings (US / UK) from Wiktionary / Wikimedia Commons.
// Once played or downloaded, a recording is kept on the device and works offline.
import * as db from './db.js';
import { fetchJson, isOnline, normEn } from './util.js';

const DAY = 86400000;
const WIKT = w => `https://en.wiktionary.org/w/api.php?action=query&format=json&origin=*&prop=images&imlimit=500&titles=${encodeURIComponent(w)}`;
const COMMONS = titles => `https://commons.wikimedia.org/w/api.php?action=query&format=json&origin=*&prop=videoinfo&viprop=url|derivatives&titles=${encodeURIComponent(titles.join('|'))}`;
const DICT = w => `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(w)}`;
const ACCENT = { us: /^file:en-us-/i, uk: /^file:en-(uk|gb)-/i };
const AUDIO_EXT = /\.(ogg|oga|opus|mp3|wav|flac)$/i;

function bestFile(titles, accent, word) {
  const list = titles.filter(t => ACCENT[accent].test(t) && AUDIO_EXT.test(t));
  const plain = t => t.toLowerCase().replace(/^file:en-(us|uk|gb)-/, '').replace(AUDIO_EXT, '');
  return list.find(t => plain(t) === word) || list[0] || '';
}

function pickIpa(entries) {
  const all = [];
  for (const e of entries) {
    if (e.phonetic) all.push(e.phonetic);
    for (const p of e.phonetics || []) if (p.text) all.push(p.text);
  }
  return all.find(t => /^[/[].{2,}[/\]]$/.test(t) && !/^[/[]-/.test(t)) || '';
}

/** Finds the recordings and the phonetic spelling of a word: { us, uk, ipa }. */
export async function lookup(word) {
  const w = String(word || '').trim().toLowerCase();
  const out = { us: '', uk: '', ipa: '' };
  const [pages, dict] = await Promise.allSettled([fetchJson(WIKT(w)), fetchJson(DICT(w))]);
  const reached = r => r.status === 'fulfilled' || r.reason?.http;
  if (!reached(pages) && !reached(dict)) throw new Error('offline');
  if (dict.status === 'fulfilled' && Array.isArray(dict.value)) out.ipa = pickIpa(dict.value);
  if (pages.status === 'fulfilled') {
    const titles = Object.values(pages.value.query?.pages || {}).flatMap(p => (p.images || []).map(i => i.title));
    const files = { us: bestFile(titles, 'us', w), uk: bestFile(titles, 'uk', w) };
    const wanted = [files.us, files.uk].filter(Boolean);
    if (wanted.length) {
      const c = await fetchJson(COMMONS(wanted));
      const src = {};
      for (const p of Object.values(c.query?.pages || {})) {
        const vi = p.videoinfo?.[0];
        if (!vi) continue;
        const mp3 = (vi.derivatives || []).find(d => /mpeg|mp3/i.test(d.type || '') || /\.mp3$/i.test(d.src || ''));
        src[p.title.toLowerCase()] = mp3?.src || vi.url;   // mp3 plays everywhere (iPhone too)
      }
      for (const a of ['us', 'uk']) if (files[a]) out[a] = src[files[a].toLowerCase()] || '';
    }
  }
  return out;
}

const key = (word, accent) => normEn(word) + '|' + accent;

export async function cached(word, accent) {
  try { return (await db.get('audio', key(word, accent)))?.blob || null; } catch { return null; }
}

async function keep(word, accent, blob) {
  try { await db.put('audio', { id: key(word, accent), blob, at: Date.now() }); } catch { /* storage full or unavailable */ }
}

async function download(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const blob = await r.blob();
  if (!blob.size) throw new Error('empty');
  return blob;
}

/** Is the stored info about a word's recordings missing or worth refreshing? */
export const needsLookup = (w, accent) => !w.rec || (!w.rec[accent] && Date.now() - (w.rec.at || 0) > 30 * DAY);

/**
 * A playable source for the word's recording, or '' when there is none.
 * w: { en, rec? }  ·  onInfo(rec, ipa) is called after a fresh lookup so it can be saved.
 */
export async function source(w, accent, onInfo) {
  const blob = await cached(w.en, accent);
  if (blob) return URL.createObjectURL(blob);
  if (!isOnline()) return '';
  let rec = w.rec;
  if (needsLookup(w, accent)) {
    try {
      const r = await lookup(w.en);
      rec = { us: r.us, uk: r.uk, at: Date.now() };
      onInfo?.(rec, r.ipa);
    } catch { return ''; }
  }
  const url = rec?.[accent];
  if (!url) return '';
  try {
    const b = await download(url);
    keep(w.en, accent, b);
    return URL.createObjectURL(b);
  } catch {
    return url;
  }
}

/** Downloads both recordings of a word for offline use. Returns how many are stored. */
export async function fetchAll(w, onInfo) {
  let rec = w.rec;
  let n = 0;
  for (const a of ['us', 'uk']) {
    if (await cached(w.en, a)) { n++; continue; }
    if (needsLookup({ ...w, rec }, a)) {
      const r = await lookup(w.en);
      rec = { us: r.us, uk: r.uk, at: Date.now() };
      onInfo?.(rec, r.ipa);
    }
    if (!rec?.[a]) continue;
    try { await keep(w.en, a, await download(rec[a])); n++; } catch { /* skip this one */ }
  }
  return n;
}

/* ---------------- playback ---------------- */
let player = null;
let playing = null;   // { url, done }

// a tiny silent sound, played inside the tap itself, so phones allow the real sound a moment later
const SILENT = (() => {
  const n = 800;
  const b = new Uint8Array(44 + n);
  const v = new DataView(b.buffer);
  const s = (o, t) => [...t].forEach((c, i) => { b[o + i] = c.charCodeAt(0); });
  s(0, 'RIFF'); v.setUint32(4, 36 + n, true); s(8, 'WAVE'); s(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true); v.setUint32(28, 8000, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true);
  s(36, 'data'); v.setUint32(40, n, true); b.fill(128, 44);
  let bin = '';
  b.forEach(x => { bin += String.fromCharCode(x); });
  return 'data:audio/wav;base64,' + btoa(bin);
})();

export function prime() {
  if (!player) player = new Audio();
  if (playing) return;
  try { player.src = SILENT; player.play().catch(() => {}); } catch { /* ignore */ }
}

export function stop() {
  if (!player || !playing) return;
  player.pause();
  const p = playing;
  playing = null;
  p.done();
}

export function play(url, { rate = 1, onStart, onEnd } = {}) {
  if (!player) player = new Audio();
  stop();
  return new Promise(resolve => {
    let finished = false;
    const done = (ok = true) => {
      if (finished) return;
      finished = true;
      player.onplaying = player.onended = player.onerror = null;
      if (url.startsWith('blob:')) setTimeout(() => URL.revokeObjectURL(url), 1000);
      if (playing?.url === url) playing = null;
      onEnd?.();
      resolve(ok);
    };
    playing = { url, done: () => done(true) };
    player.onplaying = () => onStart?.();
    player.onended = () => done(true);
    player.onerror = () => done(false);
    player.src = url;   // (re)loading resets the speed, so set it afterwards
    player.preservesPitch = true;
    player.defaultPlaybackRate = rate;
    player.playbackRate = rate;
    player.play().catch(() => done(false));
  });
}
