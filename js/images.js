// Pictures for words: the illustration Wiktionary shows on the word's page (when it has one),
// downloaded once and kept on the device.
import { fetchJson, isOnline, normEn } from './util.js';
import * as store from './store.js';

const DAY = 86400000;
const WIKT = w => `https://en.wiktionary.org/w/api.php?action=query&format=json&origin=*&prop=images&imlimit=500&titles=${encodeURIComponent(w)}`;
const COMMONS = t => `https://commons.wikimedia.org/w/api.php?action=query&format=json&origin=*&prop=imageinfo&iiprop=url|mime&iiurlwidth=520&titles=${encodeURIComponent(t)}`;
const PICTURE = /\.(jpe?g|png|webp|gif)$/i;
const NOT_A_PICTURE = /logo|icon|flag|wiki|commons|symbol|nuvola|crystal|question|edit|stub|disambig|padlock|speaker|audio|sound|map[-_ ]|\bmap\b|ipa|chart|diagram|sign[-_ ]language|asl|letter|ligature|alphabet|braille|semaphore/i;

const key = w => 'img|' + normEn(w);

/** URL of a suitable picture, or '' when the word has none. */
export async function lookup(word) {
  const w = String(word || '').trim().toLowerCase();
  const j = await fetchJson(WIKT(w));
  const titles = Object.values(j.query?.pages || {}).flatMap(p => (p.images || []).map(i => i.title));
  const pick = titles.find(t => PICTURE.test(t) && !NOT_A_PICTURE.test(t));
  if (!pick) return '';
  const c = await fetchJson(COMMONS(pick));
  const info = Object.values(c.query?.pages || {})[0]?.imageinfo?.[0];
  return info?.thumburl || info?.url || '';
}

/** Object URL of the word's picture (stored copy first), '' when it has none or we're offline. */
export async function pictureFor(w) {
  const m = await store.getMedia(key(w.en));
  if (m?.blob) return URL.createObjectURL(m.blob);
  if (!isOnline()) return '';
  if (w.img && (w.img.none ? Date.now() - (w.img.at || 0) < 30 * DAY : false)) return '';
  try {
    const src = await lookup(w.en);
    if (!src) { if (w.id) store.patchWord(w.id, { img: { none: true, at: Date.now() } }); return ''; }
    const r = await fetch(src);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const blob = await r.blob();
    await store.putMedia(key(w.en), blob, { src });
    if (w.id) store.patchWord(w.id, { img: { src, at: Date.now() } });
    return URL.createObjectURL(blob);
  } catch {
    return '';
  }
}
