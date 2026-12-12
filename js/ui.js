import { esc } from './util.js';
import { icon } from './icons.js';
import { speak, stop as stopSpeech, getPrefs, RATES } from './speech.js';
import * as audio from './audio.js';
import * as store from './store.js';

let openCount = 0;

/** Modal sheet: centered card on desktop, bottom sheet on phones. */
export function sheet({ title = '', cls = '', onClose, headExtra = '' } = {}) {
  const d = document.createElement('dialog');
  d.className = 'sheet' + (cls ? ' ' + cls : '');
  d.innerHTML = `
    <div class="sheet-card">
      <div class="sheet-head">
        <h2 class="sheet-title">${esc(title)}</h2>
        <div class="sheet-head-x">${headExtra}<button type="button" class="icon-btn" data-close aria-label="إغلاق" title="إغلاق">${icon('x')}</button></div>
      </div>
      <div class="sheet-body"></div>
      <div class="sheet-foot" hidden></div>
    </div>`;
  document.body.appendChild(d);
  const api = {
    el: d,
    body: d.querySelector('.sheet-body'),
    foot: d.querySelector('.sheet-foot'),
    close(v = '') { if (d.open) d.close(v); },
    setTitle(t) { d.querySelector('.sheet-title').textContent = t; },
    setFoot(html) { api.foot.hidden = !html; api.foot.innerHTML = html || ''; },
  };
  let downOnBackdrop = false;
  d.addEventListener('pointerdown', e => { downOnBackdrop = e.target === d; });
  d.addEventListener('click', e => {
    if ((e.target === d && downOnBackdrop) || e.target.closest('[data-close]')) api.close();
  });
  d.addEventListener('close', () => {
    openCount = Math.max(0, openCount - 1);
    if (!openCount) document.documentElement.classList.remove('lock');
    try { onClose?.(d.returnValue); } finally { d.remove(); }
  }, { once: true });
  d.showModal();
  openCount++;
  document.documentElement.classList.add('lock');
  return api;
}

/** Resolves with the chosen button's value, or null. */
/** info: one short line under the title (e.g. counts), no explanations. */
export function choose({ title, info = '', buttons }) {
  return new Promise(resolve => {
    let value = null;
    const s = sheet({ title, cls: 'small', onClose: () => resolve(value) });
    s.body.innerHTML = `${info ? `<p class="choice-info">${esc(info)}</p>` : ''}<div class="choice">${buttons.map((b, i) =>
      `<button type="button" class="btn ${b.cls || ''}" data-i="${i}">${b.icon ? icon(b.icon) : ''}<span>${esc(b.label)}</span></button>`).join('')}</div>`;
    s.body.addEventListener('click', e => {
      const b = e.target.closest('[data-i]');
      if (!b) return;
      value = buttons[+b.dataset.i].value ?? null;
      s.close();
    });
  });
}

export function promptText({ title, value = '', placeholder = '', okLabel = 'حفظ' }) {
  return new Promise(resolve => {
    let result = null;
    const s = sheet({ title, cls: 'small', onClose: () => resolve(result) });
    s.body.innerHTML = `<form class="prompt"><input class="input" type="text" dir="auto" value="${esc(value)}" placeholder="${esc(placeholder)}" autocomplete="off" required>
      <button type="submit" class="btn primary">${icon('check')}<span>${esc(okLabel)}</span></button></form>`;
    const input = s.body.querySelector('input');
    s.body.querySelector('form').addEventListener('submit', e => {
      e.preventDefault();
      const v = input.value.trim();
      if (!v) { input.focus(); return; }
      result = v;
      s.close();
    });
    input.focus();
    input.select();
  });
}

let toastTimer;
/**
 * Copies text. Tries the clipboard API, then the older copy command (it works where the API is blocked);
 * returns false only when both fail. `inside`: an open dialog (the rest of the page is inert behind it).
 */
export async function copyText(text, inside = document.body) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* blocked: try the older way */ }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;';
  inside.appendChild(ta);
  let ok = false;
  try { ta.focus(); ta.select(); ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove();
  return ok;
}

/** When copying is impossible: the text in a box, already selected, to copy by hand. */
export function showToCopy(title, text) {
  const s = sheet({ title, cls: 'small' });
  s.body.innerHTML = `<input class="input en copy-box" type="text" dir="ltr" readonly value="${esc(text)}">`;
  const input = s.body.querySelector('input');
  input.focus();
  input.select();
  input.addEventListener('click', () => input.select());
}

export function toast(msg, kind = '', ms = 2300) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.className = 'toast show' + (kind ? ' ' + kind : '');
  if (el.showPopover) {
    try { if (el.matches(':popover-open')) el.hidePopover(); el.showPopover(); } catch { /* ignore */ }
  }
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.className = 'toast';
    try { el.hidePopover?.(); } catch { /* ignore */ }
  }, ms);
}

export function stopAll() {
  audio.stop();
  stopSpeech();
  document.querySelectorAll('.speaking, .fetching').forEach(b => b.classList.remove('speaking', 'fetching'));
}

let sayToken = 0;

/**
 * Pronounces a single word: a real human recording when there is one (and it is enabled),
 * otherwise the chosen voice. w is a word entry or plain text; onInfo(rec, ipa) after a fresh lookup.
 */
export async function pronounce(btn, w, accent, onInfo) {
  const word = typeof w === 'string' ? { en: w } : w;
  if (!word || !word.en) return;
  stopAll();
  const token = ++sayToken;
  const prefs = getPrefs();
  if (prefs.human) {
    audio.prime();                       // inside the tap: lets phones play the sound after loading
    btn?.classList.add('fetching');
    const src = await audio.source(word, accent, (rec, ipa) => {
      if (word.id) store.setRecInfo(word.id, rec, ipa);
      else word.rec = rec;
      onInfo?.(rec, ipa);
    });
    btn?.classList.remove('fetching');
    if (token !== sayToken) return;      // another button was pressed meanwhile
    if (src) {
      const ok = await audio.play(src, {
        rate: RATES[prefs.rate]?.v ?? 1,
        onStart: () => btn?.classList.add('speaking'),
        onEnd: () => btn?.classList.remove('speaking'),
      });
      if (ok || token !== sayToken) return;
    }
  }
  speakWith(btn, word.en, accent);
}

/** Speaks text with the chosen voice and marks the button while it plays. */
export function speakWith(btn, text, accent) {
  audio.stop();
  document.querySelectorAll('.speaking').forEach(b => b.classList.remove('speaking'));
  const ok = speak(text, accent, {
    onStart: () => btn?.classList.add('speaking'),
    onEnd: () => btn?.classList.remove('speaking'),
  });
  if (!ok) toast('النطق غير مدعوم', 'err');
}
