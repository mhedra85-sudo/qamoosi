// Finds one example sentence containing the word.
import { fetchJson, escRe, esc, isOnline } from './util.js';

// DOMParser gives an inert document: no scripts or event handlers run.
const parser = new DOMParser();
const stripHtml = s => (parser.parseFromString(String(s || ''), 'text/html').body.textContent || '').replace(/\s+/g, ' ').trim();

function stem(w) {
  w = w.toLowerCase();
  if (w.includes(' ')) return w;
  if (w.length > 5) return w.replace(/(e|y|es|ed|ing)$/, '');
  if (w.length > 3) return w.replace(/(e|y)$/, '');
  return w;
}

function contains(sentence, word) {
  const s = stem(word);
  return new RegExp(`(^|[^a-z])${escRe(s)}`, 'i').test(sentence);
}

// a real sentence has a few words and at least one ordinary function word (lists of terms don't)
const FUNCTION_WORD = /\b(the|a|an|is|are|was|were|be|been|am|i|you|he|she|it|we|they|me|him|her|us|them|my|your|his|its|our|their|this|that|these|those|to|of|in|on|at|for|with|from|by|have|has|had|do|does|did|can|could|will|would|should|may|might|must|not|and|but|so|if|when)\b/i;
const looksLikeSentence = s => s.split(/\s+/).length >= 4 && FUNCTION_WORD.test(s) && !/;/.test(s);   // "to x; to y" = usage list

function tidy(s) {
  s = s.replace(/^["'“”‘’\s]+|["'“”‘’\s]+$/g, '').replace(/\s+/g, ' ').trim();
  if (!s) return s;
  s = s[0].toUpperCase() + s.slice(1);
  if (!/[.!?…]$/.test(s)) s += '.';
  return s;
}

const nWords = s => s.split(/\s+/).length;
const byClarity = (a, b) => Math.abs(nWords(a) - 9) - Math.abs(nWords(b) - 9);   // around 9 words reads best

/** Up to `count` real example sentences for a word; null when there is no connection. */
export async function findExamples(word, count = 3, exclude = []) {
  const r = await collect(word, exclude);
  if (!r) return null;
  return r.found.sort(byClarity).slice(0, count);
}

/** Returns a sentence, or null when there is no connection. */
export async function findSentence(word, exclude = []) {
  const w = String(word || '').trim();
  const ex = new Set(exclude.map(x => String(x).toLowerCase()));
  const r = await collect(word, exclude);
  if (!r) return null;
  if (r.found.length) {
    const pool = r.found.sort(byClarity).slice(0, 4);
    return pool[Math.floor(Math.random() * pool.length)];
  }
  const fallback = [
    `I learned the word "${w}" today.`,
    `Can you use "${w}" in a sentence?`,
    `My teacher explained the word "${w}".`,
  ].filter(s => !ex.has(s.toLowerCase()));
  return fallback[Math.floor(Math.random() * fallback.length)] || `I learned the word "${w}" today.`;
}

async function collect(word, exclude = []) {
  const w = String(word || '').trim();
  const lower = w.toLowerCase();
  const ex = new Set(exclude.map(x => String(x).toLowerCase()));
  const found = [];
  if (!isOnline()) return null;
  let reached = false;   // did any source answer at all (even "not found")?
  const note = e => { if (e && e.http) reached = true; };
  const add = raw => {
    const s = tidy(stripHtml(raw));
    if (s.length < 10 || s.length > 170 || !looksLikeSentence(s)) return;
    if (!contains(s, lower) || ex.has(s.toLowerCase()) || found.includes(s)) return;
    found.push(s);
  };

  try {
    const j = await fetchJson(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(lower)}`);
    reached = true;
    if (Array.isArray(j)) {
      for (const e of j) for (const m of e.meanings || []) for (const d of m.definitions || []) if (d.example) add(d.example);
    }
  } catch (e) { note(e); }

  if (found.length < 2) {
    try {
      const j = await fetchJson(`https://en.wiktionary.org/api/rest_v1/page/definition/${encodeURIComponent(lower.replace(/ /g, '_'))}`);
      reached = true;
      for (const e of j.en || []) {
        for (const d of e.definitions || []) {
          for (const x of d.parsedExamples || []) add(x.example);
          if (!d.parsedExamples) for (const x of d.examples || []) add(x);
        }
      }
    } catch (e) { note(e); }
  }
  if (!found.length && !reached) return null;
  return { found };
}

/** Escaped sentence with the word highlighted. */
export function highlight(sentence, word) {
  const text = String(sentence || '');
  const s = stem(String(word || ''));
  if (!s) return esc(text);
  const re = new RegExp(`(^|[^a-z])(${escRe(s)}[a-z'’]*)`, 'gi');
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    const start = m.index + m[1].length;
    out += esc(text.slice(last, start)) + '<mark>' + esc(m[2]) + '</mark>';
    last = start + m[2].length;
    if (re.lastIndex <= m.index) re.lastIndex = m.index + 1;
  }
  return out + esc(text.slice(last));
}
