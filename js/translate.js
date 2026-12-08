// Meaning suggestions from online sources, merged and de-duplicated.
import { fetchJson, AR_RE, LATIN_RE, normAny, cleanWord, isOnline } from './util.js';

const POS_AR = {
  noun: 'اسم', verb: 'فعل', adjective: 'صفة', adverb: 'ظرف', preposition: 'حرف جر',
  pronoun: 'ضمير', conjunction: 'أداة ربط', interjection: 'تعجب', abbreviation: 'اختصار',
  phrase: 'عبارة', article: 'أداة تعريف', prefix: 'بادئة', suffix: 'لاحقة',
  'auxiliary verb': 'فعل مساعد', particle: 'أداة', number: 'عدد', determiner: 'محدد',
};

const cache = new Map();

// at most 3 lookups in flight (OCR review can request many words at once)
let active = 0;
const waiting = [];
function limited(fn) {
  return new Promise((resolve, reject) => {
    const start = () => {
      active++;
      fn().then(resolve, reject).finally(() => { active--; const next = waiting.shift(); if (next) next(); });
    };
    if (active < 3) start(); else waiting.push(start);
  });
}

async function fromGoogle(q, sl, tl) {
  const url = 'https://translate.googleapis.com/translate_a/single?client=gtx'
    + `&sl=${sl}&tl=${tl}&hl=en&dt=t&dt=bd&dt=at&dj=1&q=${encodeURIComponent(q)}`;
  const j = await fetchJson(url);
  const main = (j.sentences || []).map(s => s.trans || '').join('').trim();
  const groups = (j.dict || []).map(d => ({
    pos: d.pos || '',
    terms: d.entry?.length ? d.entry.map(e => e.word) : (d.terms || []),
  }));
  const alts = [];
  for (const a of j.alternative_translations || []) for (const x of a.alternative || []) alts.push(x.word_postproc);
  return { main, groups, alts };
}

async function fromMyMemory(q, sl, tl) {
  const j = await fetchJson(`https://api.mymemory.translated.net/get?q=${encodeURIComponent(q)}&langpair=${sl}|${tl}`);
  const out = [];
  if (j?.responseData?.translatedText) out.push(j.responseData.translatedText);
  for (const m of j?.matches || []) if (m.translation && (+m.match || 0) >= 0.6) out.push(m.translation);
  return out;
}

function clean(t, tl) {
  t = cleanWord(String(t || '').replace(/^[\s"'«»“”(.,;:!?؟،]+|[\s"'«»“”).,;:!?؟،]+$/g, ''));
  if (tl === 'en' && !/^[A-Z]{2,5}$/.test(t)) t = t.toLowerCase();
  return t;
}

function valid(t, tl, q) {
  if (!t || t.length > 48) return false;
  if (normAny(t) === normAny(q)) return false;
  if (t.split(' ').length > (tl === 'ar' ? 6 : 4)) return false;
  if (tl === 'ar') return AR_RE.test(t) && !LATIN_RE.test(t);
  return LATIN_RE.test(t) && !AR_RE.test(t);
}

/** Full translation of a sentence (English → Arabic by default); '' when offline or it fails. */
export async function translateText(text, sl = 'en', tl = 'ar') {
  const t = String(text || '').trim();
  if (!t || !isOnline()) return '';
  return limited(async () => {
    try {
      const j = await fetchJson('https://translate.googleapis.com/translate_a/single?client=gtx'
        + `&sl=${sl}&tl=${tl}&dt=t&dj=1&q=${encodeURIComponent(t)}`);
      const out = (j.sentences || []).map(s => s.trans || '').join('').trim();
      if (out) return out;
    } catch { /* try the second source */ }
    try {
      const j = await fetchJson(`https://api.mymemory.translated.net/get?q=${encodeURIComponent(t)}&langpair=${sl}|${tl}`);
      return cleanWord(j?.responseData?.translatedText || '');
    } catch { return ''; }
  });
}

/**
 * dir: 'en-ar' | 'ar-en'
 * returns { ok, groups: [{ label, terms: [] }] } — first group is the main translation.
 */
export function lookup(query, dir = 'en-ar') {
  const q = cleanWord(query);
  const [sl, tl] = dir.split('-');
  const key = dir + '|' + q.toLowerCase();
  if (cache.has(key)) return Promise.resolve(cache.get(key));
  if (!isOnline()) return Promise.resolve({ ok: false, groups: [] });
  return limited(async () => {
    // MyMemory is noisier: only consulted when the main source fails or finds almost nothing
    const g = await fromGoogle(q, sl, tl).then(value => ({ status: 'fulfilled', value }), () => ({ status: 'rejected' }));
    const gCount = g.status === 'fulfilled' ? g.value.groups.reduce((n, d) => n + d.terms.length, 0) + (g.value.main ? 1 : 0) : 0;
    const m = gCount >= 2
      ? { status: 'rejected' }
      : await fromMyMemory(q, sl, tl).then(value => ({ status: 'fulfilled', value }), () => ({ status: 'rejected' }));
    const seen = new Set();
    const groups = [];
    const push = (group, raw) => {
      const t = clean(raw, tl);
      if (!valid(t, tl, q)) return;
      const k = normAny(t);
      if (seen.has(k)) return;
      seen.add(k);
      group.terms.push(t);
    };
    if (g.status === 'fulfilled') {
      const top = { label: '', terms: [] };
      push(top, g.value.main);
      if (top.terms.length) groups.push(top);
      for (const d of g.value.groups) {
        const grp = { label: POS_AR[d.pos] || d.pos || '', terms: [] };
        d.terms.slice(0, 14).forEach(t => push(grp, t));
        if (grp.terms.length) groups.push(grp);
      }
    }
    const other = { label: 'أخرى', terms: [] };
    if (g.status === 'fulfilled') g.value.alts.forEach(t => push(other, t));
    if (m.status === 'fulfilled') m.value.slice(0, 10).forEach(t => push(other, t));
    if (other.terms.length) groups.push(other);
    const res = { ok: g.status === 'fulfilled' || m.status === 'fulfilled', groups };
    if (res.ok && groups.length) cache.set(key, res);
    return res;
  });
}
