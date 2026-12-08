export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ESC[c]);

export const AR_RE = /[؀-ۿݐ-ݿﭐ-﷿ﹰ-﻿]/;
export const LATIN_RE = /[A-Za-z]/;
export const isArabic = s => AR_RE.test(String(s || ''));

export function normAr(s) {
  return String(s || '')
    .replace(/[ً-ٰٟۖ-ۭـ]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export const normEn = s => String(s || '').toLowerCase().replace(/[’`]/g, "'").replace(/\s+/g, ' ').trim();
export const normAny = s => normAr(normEn(s));
export const cleanWord = s => String(s || '').replace(/\s+/g, ' ').trim();

export const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });
export const lessonCollator = new Intl.Collator('ar', { numeric: true, sensitivity: 'base' });

export function uid(prefix = 'x') {
  const r = (globalThis.crypto && crypto.randomUUID)
    ? crypto.randomUUID()
    : Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  return prefix + '_' + r;
}

export function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

export function lsGet(k, d = '') {
  try { const v = localStorage.getItem(k); return v === null ? d : v; } catch { return d; }
}
export function lsSet(k, v) {
  try { localStorage.setItem(k, v); } catch { /* storage unavailable */ }
}

const scripts = new Map();
export function loadScript(src) {
  if (scripts.has(src)) return scripts.get(src);
  const p = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.crossOrigin = 'anonymous';
    s.onload = () => resolve();
    s.onerror = () => { s.remove(); scripts.delete(src); reject(new Error('load failed: ' + src)); };
    document.head.appendChild(s);
  });
  scripts.set(src, p);
  return p;
}

export async function fetchJson(url, { timeout = 9000 } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeout);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    if (!r.ok) { const e = new Error('HTTP ' + r.status); e.http = true; throw e; }
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

export const isOnline = () => navigator.onLine !== false;

/** Arabic count of words: كلمة · كلمتين · 3 كلمات · 11 كلمة */
export function wordsLabel(n) {
  if (n === 1) return 'كلمة واحدة';
  if (n === 2) return 'كلمتين';
  if (n >= 3 && n <= 10) return `${n} كلمات`;
  return `${n} كلمة`;
}

const dateFmt =new Intl.DateTimeFormat('ar-EG-u-nu-latn', { day: 'numeric', month: 'long', year: 'numeric' });
export const fmtDate = ms => dateFmt.format(new Date(ms || Date.now()));

export function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

export const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Escapes text and wraps the first case-insensitive match of q in <mark>. */
export function markText(text, q) {
  const t = String(text || '');
  const needle = String(q || '').trim();
  if (!needle) return esc(t);
  const i = t.toLowerCase().indexOf(needle.toLowerCase());
  if (i < 0) return esc(t);
  return esc(t.slice(0, i)) + '<mark>' + esc(t.slice(i, i + needle.length)) + '</mark>' + esc(t.slice(i + needle.length));
}
