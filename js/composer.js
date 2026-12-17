// Word editor: type a word (English or Arabic), pick meanings, pick a lesson.
import { lookup } from './translate.js';
import { esc, isArabic, normAny, normEn, normAr, cleanWord, debounce } from './util.js';
import { icon } from './icons.js';
import * as store from './store.js';
import { promptText, pronounce } from './ui.js';

export class Composer {
  constructor({ word = '', meanings = [], lessonId = '', editId = null, compact = false, onChange = () => {}, onRemove = null, noLookup = false, presetGroup = 'saved' } = {}) {
    this.originalId = editId;
    this.targetId = editId;
    this.dupId = null;
    this.onChange = onChange;
    this.onRemove = onRemove;
    this.items = [];      // { text, k, group, sel, fromDup }
    this.groups = [];     // [{ key, label }] from the last lookup
    this.cands = null;    // { origin, list: [{ text, exists }] } for Arabic input
    this.status = '';
    this.req = 0;
    this.lastLooked = '';

    const el = document.createElement('div');
    el.className = 'cmp' + (compact ? ' compact' : '');
    el.innerHTML = `
      <div class="cmp-top">
        <textarea class="cmp-input" rows="1" aria-label="الكلمة أو الجملة" dir="auto" placeholder="English · عربي" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" enterkeyhint="search"></textarea>
        <button type="button" class="say-sq" data-say="us" aria-label="American" title="American">${icon('volume')}<small>US</small></button>
        <button type="button" class="say-sq" data-say="uk" aria-label="British" title="British">${icon('volume')}<small>UK</small></button>
        ${onRemove ? `<button type="button" class="icon-btn" data-remove aria-label="إزالة" title="إزالة">${icon('x')}</button>` : ''}
      </div>
      <div class="cmp-status" hidden></div>
      <div class="cmp-cands"></div>
      <div class="cmp-groups"></div>
      <div class="cmp-custom">
        <input class="input" type="text" dir="rtl" placeholder="اكتب المعنى هنا" autocomplete="off" enterkeyhint="done">
        <button type="button" class="btn icon-only" data-add-custom aria-label="إضافة معنى" title="إضافة معنى">${icon('plus')}</button>
      </div>
      <div class="cmp-lesson">
        <span class="lbl">الدرس</span>
        <select class="select"></select>
        <button type="button" class="icon-btn" data-new-lesson aria-label="درس جديد" title="درس جديد">${icon('folder-plus')}</button>
      </div>`;
    this.el = el;
    this.input = el.querySelector('.cmp-input');
    this.statusEl = el.querySelector('.cmp-status');
    this.candsEl = el.querySelector('.cmp-cands');
    this.groupsEl = el.querySelector('.cmp-groups');
    this.customIn = el.querySelector('.cmp-custom input');
    this.select = el.querySelector('select');

    this.input.value = word;
    const later = debounce(() => this.run(), 650);
    this.input.addEventListener('input', () => {
      this.req++;
      if (normEn(this.word) !== this.lastLooked) {
        this.dropSuggestions();
        this.lastLooked = '';
        this.checkDup(this.word);
        this.render();
      }
      this.changed();
      later();
    });
    this.input.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); this.run(); }
    });
    this.customIn.addEventListener('input', () => this.changed());
    this.customIn.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); this.addCustom(); }
    });
    this.select.addEventListener('change', () => this.changed());
    el.addEventListener('click', e => this.onClick(e));

    this.fillLessons(lessonId);
    this.unsub = store.onChange(d => { if (d.type === 'lessons') this.fillLessons(this.select.value); });
    // suggestions come back by themselves once the connection returns
    this.onOnline = () => { if (this.status === 'offline') { this.lastLooked = ''; this.run(); } };
    window.addEventListener('online', this.onOnline);

    meanings.forEach(m => this.add(m, presetGroup, true));
    this.render();
    if (cleanWord(word)) {
      // meanings already supplied (e.g. by AI): skip the online lookup until the word is changed
      if (noLookup) { this.checkDup(this.word); this.lastLooked = normEn(this.word); this.render(); } else this.run(true);
    }
  }

  /* ---------- data ---------- */
  add(text, group, sel = false, fromDup = false) {
    text = cleanWord(text);
    if (!text) return null;
    const k = normAny(text);
    const ex = this.items.find(i => i.k === k);
    if (ex) { if (sel) ex.sel = true; return ex; }
    const it = { text, k, group, sel, fromDup };
    this.items.push(it);
    return it;
  }

  dropSuggestions() {
    this.items = this.items.filter(i => i.group === 'saved' || i.group === 'ai' || i.group === 'custom');
    this.groups = [];
  }

  order() {
    const keys = ['saved', 'ai', ...this.groups.map(g => g.key), 'custom'];
    return keys.map(k => ({ key: k, items: this.items.filter(i => i.group === k) }));
  }

  get word() { return cleanWord(this.input.value); }
  get selCount() { return this.items.filter(i => i.sel).length; }
  isValid() { const w = this.word; return !!w && !isArabic(w) && (this.selCount > 0 || !!cleanWord(this.customIn.value) || ((!navigator.onLine || this.status === 'offline') && !this.originalId)); }

  getValue() {
    this.checkDup(this.word);
    const ar = this.order().flatMap(g => g.items.filter(i => i.sel).map(i => i.text));
    if (cleanWord(this.customIn.value)) ar.push(cleanWord(this.customIn.value));
    return {
      id: this.targetId,
      en: this.word,
      ar,
      lessonId: this.select.value,
      replaceId: this.originalId && this.originalId !== this.targetId ? this.originalId : null,
    };
  }

  setLesson(id) { this.fillLessons(id); this.changed(); }

  changed() { try { this.onChange(this); } catch (e) { console.error(e); } }

  focus() { this.input.focus(); }

  reset() {
    this.req++;
    this.input.value = '';
    fitText(this.input);
    this.items = [];
    this.groups = [];
    this.cands = null;
    this.status = '';
    this.dupId = null;
    this.originalId = this.targetId = null;
    this.lastLooked = '';
    this.customIn.value = '';
    this.render();
    this.changed();
    this.focus();
  }

  destroy() { this.req++; this.unsub?.(); window.removeEventListener('online', this.onOnline); }

  /* ---------- lookups ---------- */
  async run(initial = false) {
    const v = this.word;
    const id = ++this.req;
    if (!v) {
      this.cands = null;
      this.dropSuggestions();
      this.checkDup('');
      this.status = '';
      this.lastLooked = '';
      this.render();
      this.changed();
      return;
    }
    if (isArabic(v)) { await this.runArabic(v, id); return; }

    this.cands = null;
    this.checkDup(v);
    if (!initial && normEn(v) === this.lastLooked && this.status !== 'loading') { this.render(); this.changed(); return; }
    this.lastLooked = normEn(v);
    this.status = 'loading';
    this.render();
    this.changed();
    let res;
    try { res = await lookup(v, 'en-ar'); } catch { res = { ok: false, groups: [] }; }
    if (id !== this.req) return;
    this.dropSuggestions();
    this.groups = res.groups.map((g, gi) => ({ key: 'g' + gi, label: g.label, weak: !!g.weak }));
    res.groups.forEach((g, gi) => g.terms.forEach(t => this.add(t, 'g' + gi)));
    if (!this.items.some(i => i.sel)) {
      // the first reliable meaning is chosen; backup-source meanings wait for the user's choice
      const sure = new Set(this.groups.filter(g => !g.weak).map(g => g.key));
      const first = this.items.find(i => sure.has(i.group));
      if (first) first.sel = true;
    }
    this.status = res.ok ? '' : 'offline';
    this.render();
    this.changed();
  }

  async runArabic(v, id) {
    this.checkDup('');
    this.lastLooked = '';
    this.status = 'loading';
    this.render();
    let res;
    try { res = await lookup(v, 'ar-en'); } catch { res = { ok: false, groups: [] }; }
    if (id !== this.req) return;
    const map = new Map();
    const nv = normAr(v);
    for (const w of store.state.words) {
      if (w.ar.some(m => normAr(m) === nv)) map.set(normEn(w.en), { text: w.en, exists: true });
    }
    for (const g of res.groups) {
      for (const t of g.terms) {
        const k = normEn(t);
        if (!map.has(k)) map.set(k, { text: t, exists: !!store.findByEn(t) });
      }
    }
    this.cands = { origin: v, list: [...map.values()].slice(0, 14) };
    this.status = res.ok ? '' : 'offline';
    this.render();
    this.changed();
  }

  pickCandidate(text) {
    const origin = this.cands?.origin;
    this.cands = null;
    this.input.value = text;
    fitText(this.input);
    if (origin) this.add(origin, 'custom', true);
    this.run();
  }

  checkDup(v) {
    const dup = v ? store.findByEn(v) : null;
    if (this.dupId && (!dup || dup.id !== this.dupId)) {
      this.items = this.items.filter(i => !i.fromDup);
      this.dupId = null;
      this.targetId = this.originalId;
    }
    if (dup && dup.id !== this.originalId && dup.id !== this.dupId) {
      this.dupId = dup.id;
      this.targetId = dup.id;
      dup.ar.forEach(m => this.add(m, 'saved', true, true));
      if (!this.select.value && dup.lessonId) this.fillLessons(dup.lessonId);
    }
  }

  addCustom() {
    const t = cleanWord(this.customIn.value);
    if (!t) { this.customIn.focus(); return; }
    this.add(t, 'custom', true);
    this.customIn.value = '';
    this.render();
    this.changed();
    this.customIn.focus();
  }

  async newLesson() {
    const name = await promptText({ title: 'درس جديد', value: store.nextLessonName(), placeholder: 'رقم أو اسم الدرس' });
    if (!name) return;
    const l = await store.addLesson(name);
    if (l) this.setLesson(l.id);
  }

  fillLessons(val = '') {
    const ls = store.state.lessons;
    this.select.innerHTML = '<option value="">— بدون درس —</option>'
      + ls.map(l => `<option value="${esc(l.id)}">${esc(l.name)}</option>`).join('');
    this.select.value = ls.some(l => l.id === val) ? val : '';
  }

  /* ---------- view ---------- */
  onClick(e) {
    const t = e.target;
    let b;
    if ((b = t.closest('[data-i]'))) {
      const it = this.items[+b.dataset.i];
      if (!it) return;
      it.sel = !it.sel;
      b.classList.toggle('on', it.sel);
      b.setAttribute('aria-pressed', String(it.sel));
      this.changed();
    } else if ((b = t.closest('[data-cand]'))) {
      this.pickCandidate(b.dataset.cand);
    } else if ((b = t.closest('[data-say]'))) {
      const w = this.word;
      if (w && !isArabic(w)) pronounce(b, { en: w }, b.dataset.say);
    } else if (t.closest('[data-add-custom]')) {
      this.addCustom();
    } else if (t.closest('[data-new-lesson]')) {
      this.newLesson();
    } else if (t.closest('[data-remove]')) {
      this.onRemove?.(this);
    }
  }

  render() {
    const flags = [];
    if (this.status === 'loading') flags.push('<span class="spin" role="progressbar" aria-label="..."></span>');
    if (this.status === 'offline') flags.push(`<span class="flag warn">${icon('wifi-off')}<span>غير متصل · يمكنك حفظ الكلمة وإضافة المعنى لاحقًا</span></span>`);
    if (this.dupId) flags.push(`<span class="flag ok">${icon('check')}<span>موجودة</span></span>`);
    this.statusEl.innerHTML = flags.join('');
    this.statusEl.hidden = !flags.length;

    this.candsEl.innerHTML = this.cands && this.cands.list.length
      ? `<div class="grp"><div class="grp-label en">English</div><div class="chips">${this.cands.list.map(c =>
        `<button type="button" class="chip en" dir="ltr" data-cand="${esc(c.text)}">${c.exists ? icon('check', 'mini-ok') : ''}<span>${esc(c.text)}</span></button>`).join('')}</div></div>`
      : '';

    const labels = { saved: 'محفوظة', ai: 'مقترحة', custom: 'مضافة' };
    this.groups.forEach(g => { labels[g.key] = g.label; });
    this.groupsEl.innerHTML = this.order().filter(g => g.items.length).map(g => `
      <div class="grp">
        ${labels[g.key] ? `<div class="grp-label">${esc(labels[g.key])}</div>` : ''}
        <div class="chips">${g.items.map(it => {
          const i = this.items.indexOf(it);
          return `<button type="button" class="chip${it.sel ? ' on' : ''}" data-i="${i}" aria-pressed="${it.sel}">${icon('check', 'chip-ic')}<span>${esc(it.text)}</span></button>`;
        }).join('')}</div>
      </div>`).join('');
  }
}

export function fitText(el) {
  if (!el.isConnected) return;
  el.style.height = 'auto';
  el.style.height = (el.scrollHeight + el.offsetHeight - el.clientHeight) + 'px';
}
