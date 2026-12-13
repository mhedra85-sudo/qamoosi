import * as store from './store.js';
import * as speech from './speech.js';
import { $, $$, esc, normAny, normEn, normAr, isArabic, fmtDate, debounce, collator, lsGet, lsSet, markText, today, downloadBlob, cleanWord, wordsLabel } from './util.js';
import { icon, hydrateIcons } from './icons.js';
import { sheet, choose, promptText, toast, speakWith, pronounce, stopAll, copyText, showToCopy } from './ui.js';
import * as audio from './audio.js';
import { Composer } from './composer.js';
import { findSentence, findExamples, highlight } from './sentence.js';
import { translateText } from './translate.js';
import * as ai from './ai.js';
import * as images from './images.js';
import * as grammar from './grammar.js';
import * as quiz from './quiz.js';
import * as sync from './sync.js';
import { mode as dbMode } from './db.js';

const NONE = '__none';
const SAMPLE = 'Hello! Welcome to your dictionary.';

const ui = {
  view: 'home',   // the app opens on its home page (sections of tiles); the other views are one tap away
  lessonId: lsGet('q:lesson', ''),
  query: '',
  selected: new Set(),
  list: [],          // ids of the words currently on screen, in order
};
let installEvt = null;
const main = $('#main');

/* ================= boot ================= */
async function boot() {
  hydrateIcons(document);
  try { await store.load(); } catch (e) { console.error(e); toast('خطأ في التخزين', 'err'); }
  // without IndexedDB the app keeps working, but words are kept in a small temporary space and files can't be
  // saved: say so plainly, so an empty list is never mistaken for lost words (and offer to try again)
  if (dbMode() === 'fallback') $('#storageWarn').hidden = false;
  speech.neural.refresh();   // are the smart voices downloaded?
  bind();
  render();
  store.onChange(() => render());
  sync.onStatus(showSyncDot);
  showSyncDot(sync.getStatus());
  sync.start();               // shared dictionary with the group, when this device belongs to one
  // known wrong meanings saved by an older version (after sync.start so the repairs reach the group)
  import('./fixes.js').then(m => m.repairKnownMeanings())
    .then(n => { if (n) toast(`تم تصحيح ${wordsLabel(n)}`, 'ok', 3800); })
    .catch(e => console.warn(e));
  watchHeader();
  refreshAiButton();
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

function watchHeader() {
  const hdr = $('#hdr');
  const set = () => document.documentElement.style.setProperty('--hdr-h', hdr.offsetHeight + 'px');
  set();
  if ('ResizeObserver' in window) new ResizeObserver(set).observe(hdr);
}

function bind() {
  $('#btnAdd').addEventListener('click', () => openEditor());
  $('#btnBulk').addEventListener('click', openBulk);
  $('#btnAi').addEventListener('click', () => openAi());
  window.addEventListener('q:need-ai', () => openAi());   // a screen needs an AI key (e.g. grammar)
  $('#btnCam').addEventListener('click', openCamera);
  $('#btnImg').addEventListener('click', () => $('#fileImg').click());
  for (const id of ['#fileImg', '#fileCam']) {
    $(id).addEventListener('change', e => {
      const files = [...(e.target.files || [])];
      e.target.value = '';
      if (files.length) startImport(files);
    });
  }
  $('#fileBackup').addEventListener('change', e => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (f) restoreBackup(f);
  });
  $('#btnVoice').addEventListener('click', () => openVoice());
  $('#storageRetry').addEventListener('click', () => location.reload());
  // the sidebar: always shown on wide screens (the button folds it), slides in from the right on phones
  $('#btnMenu').addEventListener('click', () => {
    if (matchMedia('(min-width: 1000px)').matches) document.body.classList.toggle('side-min');
    else if ($('#side').classList.contains('open')) closeSide(); else openSide();
  });
  $('#sideShade').addEventListener('click', closeSide);
  $('#side').addEventListener('click', e => {
    const m = e.target.closest('[data-m]');
    if (m) { closeSide(); runMenu(m.dataset.m); } else if (e.target.closest('.tab, .side-item')) closeSide();
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && $('#side').classList.contains('open')) closeSide(); });
  $$('.tab').forEach(t => t.addEventListener('click', () => {
    if (ui.query) { $('#q').value = ''; setQuery(''); }
    setView(t.dataset.view);
  }));

  const q = $('#q');
  const onType = debounce(() => setQuery(q.value), 120);
  q.addEventListener('input', () => { $('#qClear').hidden = !q.value; onType(); });
  q.addEventListener('keydown', e => { if (e.key === 'Escape') { q.value = ''; setQuery(''); } });
  $('#qClear').addEventListener('click', () => { q.value = ''; setQuery(''); q.focus(); });
  document.addEventListener('keydown', e => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName) || document.querySelector('dialog[open]');
    if (e.key === '/' && !typing) { e.preventDefault(); q.focus(); }
  });

  main.addEventListener('click', onMainClick);
  $('#letters').addEventListener('click', e => { const b = e.target.closest('[data-jump]'); if (b && !b.disabled) jumpTo(b.dataset.jump); });
  let spyQueued = false;
  window.addEventListener('scroll', () => {
    if (spyQueued) return;
    spyQueued = true;
    requestAnimationFrame(() => { spyQueued = false; spyLetter(); });
  }, { passive: true });
  main.addEventListener('change', onMainChange);
  $('#selbar').addEventListener('click', onSelbarClick);

  const net = () => { $('#netOff').hidden = navigator.onLine !== false; };
  window.addEventListener('online', net);
  window.addEventListener('offline', net);
  net();

  window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; $('#sideInstall').hidden = false; });
  window.addEventListener('appinstalled', () => { installEvt = null; $('#sideInstall').hidden = true; });
}

/* ================= state helpers ================= */
const VIEWS = ['home', 'az', 'lessons', 'grammar', 'quiz'];
function setView(v) {
  ui.view = VIEWS.includes(v) ? v : 'az';
  lsSet('q:view', ui.view);
  render();
  window.scrollTo({ top: 0 });
}

function setQuery(v) {
  ui.query = cleanWord(v);
  $('#qClear').hidden = !$('#q').value;
  document.body.classList.toggle('searching', !!ui.query);
  render();
}

function setLesson(id) {
  ui.lessonId = id;
  lsSet('q:lesson', id);
  render();
}

function lessonTabs() {
  const counts = new Map();
  for (const w of store.state.words) {
    const k = store.lessonKey(w);
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const tabs = store.state.lessons.map(l => ({ id: l.id, name: l.name, n: counts.get(l.id) || 0 }));
  if (counts.get('')) tabs.push({ id: NONE, name: 'بدون درس', n: counts.get('') });
  return tabs;
}

const wordsOfLesson = id => store.state.words.filter(w => (id === NONE ? !store.lessonKey(w) : w.lessonId === id));
const quizContext = () => ({ lessons: lessonTabs(), selected: [...ui.selected].filter(id => store.getWord(id)), wordsOfLesson });

function letterOf(en) {
  const c = String(en || '').trim().charAt(0).toUpperCase();
  return /[A-Z]/.test(c) ? c : '#';
}

/* ================= render ================= */
function render() {
  $('#cntWords').textContent = store.state.words.length;
  $('#cntLessons').textContent = store.state.lessons.length;
  $('#cntGrammar').textContent = store.state.grammar.length;
  const n = store.state.words.length;
  $('#totalWords b').textContent = n;
  $('#totalWords span').textContent = n >= 3 && n <= 10 ? 'كلمات' : n === 2 ? 'كلمتان' : 'كلمة';
  $$('.tab').forEach(t => {
    const on = !ui.query && t.dataset.view === ui.view;
    t.classList.toggle('on', on);
    t.setAttribute('aria-selected', String(on));
  });
  for (const id of [...ui.selected]) if (!store.getWord(id)) ui.selected.delete(id);
  document.body.dataset.view = ui.query ? 'search' : ui.view;
  $('#azbar').hidden = true;   // the A–Z strip belongs to the alphabetical view only (renderAZ shows it)
  if (ui.query) renderSearch();
  else if (ui.view === 'lessons') renderLessons();
  else if (ui.view === 'grammar') { ui.list = []; grammar.render(main); }
  else if (ui.view === 'quiz') { ui.list = []; quiz.renderHome(main, quizContext()); }
  else if (ui.view === 'home') { ui.list = []; renderHome(); }
  else renderAZ();
  updateMe();
  updateSelBar();
}

function rowHtml(w, { lesson = false, hl = '' } = {}) {
  const sel = ui.selected.has(w.id);
  const ln = lesson ? store.lessonName(w.lessonId) : '';
  const arHl = isArabic(hl) ? hl : '';
  const enHl = isArabic(hl) ? '' : hl;
  return `<li class="row${sel ? ' sel' : ''}" data-id="${esc(w.id)}">
    <label class="ck"><input type="checkbox"${sel ? ' checked' : ''} aria-label="تحديد ${esc(w.en)}"><span class="ck-box">${icon('check')}</span></label>
    <button type="button" class="row-main" data-open>
      <span class="row-en en" dir="ltr">${markText(w.en, enHl)}</span>
      <span class="row-ar">${markText(w.ar.join('، '), arHl)}</span>
    </button>
    ${ln ? `<span class="tag" title="${esc(ln)}">${esc(ln)}</span>` : ''}
    <div class="row-say">
      <button type="button" class="say-chip" data-say="us" aria-label="American" title="American">${icon('volume')}<span>US</span></button>
      <button type="button" class="say-chip" data-say="uk" aria-label="British" title="British">${icon('volume')}<span>UK</span></button>
    </div>
  </li>`;
}

function emptyHtml(ic, buttons = []) {
  return `<div class="empty">${icon(ic, 'empty-ic')}
    <div class="empty-btns">${buttons.map(([attr, ic2, label, cls]) =>
      `<button type="button" class="btn ${cls || ''}" ${attr}>${icon(ic2)}<span>${label}</span></button>`).join('')}</div></div>`;
}

function renderAZ() {
  const words = store.state.words;
  ui.list = words.map(w => w.id);
  if (!words.length) {
    main.innerHTML = emptyHtml('book', [['data-add', 'plus', 'إضافة كلمة', 'primary'], ['data-cam', 'camera', 'تصوير']]);
    return;
  }
  const groups = new Map();
  for (const w of words) {
    const L = letterOf(w.en);
    if (!groups.has(L)) groups.set(L, []);
    groups.get(L).push(w);
  }
  const letters = [...groups.keys()];
  fillLetters(letters);
  main.innerHTML = `
    ${letters.map(L => `
      <section class="lsec" id="sec-${L === '#' ? 'num' : L}">
        <h3 class="letter" dir="ltr">${L}</h3>
        <ul class="list">${groups.get(L).map(w => rowHtml(w, { lesson: true })).join('')}</ul>
      </section>`).join('')}`;
}

/* ---- the A–Z strip in the fixed band: all letters on one line, the ones without words dimmed ---- */
const AZ = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
function fillLetters(present) {
  const has = new Set(present);
  $('#letters').innerHTML = (has.has('#') ? [...AZ, '#'] : AZ)
    .map(L => `<button type="button" data-jump="${L}"${has.has(L) ? '' : ' disabled'}>${L}</button>`).join('');
  $('#azbar').hidden = false;
  spyLetter();
}

function jumpTo(L) {
  document.getElementById('sec-' + (L === '#' ? 'num' : L))?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/** Lights the letter of the section at the top of the screen (and keeps it in view on a narrow strip). */
function spyLetter() {
  const nav = $('#letters');
  if ($('#azbar').hidden || !nav.children.length) return;
  const top = $('#hdr').offsetHeight + 24;
  let cur = null;
  for (const sec of $$('.lsec', main)) { if (sec.getBoundingClientRect().top <= top) cur = sec; else break; }
  const L = cur ? (cur.id === 'sec-num' ? '#' : cur.id.slice(4)) : (nav.querySelector('button:not(:disabled)')?.dataset.jump || '');
  let on = null;
  for (const b of nav.children) { const hit = b.dataset.jump === L; b.classList.toggle('on', hit); if (hit) on = b; }
  if (on && nav.scrollWidth > nav.clientWidth) {
    const left = on.offsetLeft - nav.scrollLeft;
    if (left < 0 || left + on.offsetWidth > nav.clientWidth) nav.scrollTo({ left: on.offsetLeft - nav.clientWidth / 2 + on.offsetWidth / 2, behavior: 'smooth' });
  }
}

function renderSearch() {
  const q = ui.query;
  const ar = isArabic(q);
  const nq = ar ? normAr(q) : normEn(q);
  const res = [];
  for (const w of store.state.words) {
    let score = -1;
    if (!ar) {
      const en = normEn(w.en);
      if (en === nq) score = 0;
      else if (en.startsWith(nq)) score = 1;
      else if (en.includes(nq)) score = 3;
    }
    if (score < 0) {
      for (const m of w.ar) {
        const nm = normAny(m);
        if (nm === nq) { score = 0; break; }
        if (nm.split(' ').some(p => p.startsWith(nq))) score = score < 0 ? 2 : Math.min(score, 2);
        else if (nm.includes(nq) && score < 0) score = 4;
      }
    }
    if (score >= 0) res.push([score, w]);
  }
  res.sort((a, b) => a[0] - b[0] || collator.compare(a[1].en, b[1].en));
  ui.list = res.map(r => r[1].id);
  main.innerHTML = res.length
    ? `<div class="res-head"><span class="pill">${res.length}</span></div>
       <ul class="list">${res.map(r => rowHtml(r[1], { lesson: true, hl: q })).join('')}</ul>`
    : `<div class="empty">${icon('search', 'empty-ic')}<p>لا نتائج</p>
       <div class="empty-btns"><button type="button" class="btn primary" data-add-q>${icon('plus')}<span>إضافة «${esc(q)}»</span></button></div></div>`;
}

function renderLessons() {
  const tabs = lessonTabs();
  if (!tabs.length) {
    ui.list = [];
    main.innerHTML = emptyHtml('folder', [['data-lesson-new', 'folder-plus', 'درس جديد', 'primary']]);
    return;
  }
  if (!tabs.some(t => t.id === ui.lessonId)) ui.lessonId = tabs[0].id;
  const idx = tabs.findIndex(t => t.id === ui.lessonId);
  const cur = tabs[idx];
  const words = wordsOfLesson(cur.id);
  ui.list = words.map(w => w.id);
  const allSel = words.length > 0 && words.every(w => ui.selected.has(w.id));
  main.innerHTML = `
    <div class="lbar">
      <button type="button" class="icon-btn" data-lnav="-1" ${idx <= 0 ? 'disabled' : ''} aria-label="الدرس السابق" title="الدرس السابق">${icon('chev-right')}</button>
      <div class="ltabs">${tabs.map(t => `<button type="button" class="ltab${t.id === cur.id ? ' on' : ''}" data-lesson="${esc(t.id)}"><span>${esc(t.name)}</span><b>${t.n}</b></button>`).join('')}</div>
      <button type="button" class="icon-btn" data-lnav="1" ${idx >= tabs.length - 1 ? 'disabled' : ''} aria-label="الدرس التالي" title="الدرس التالي">${icon('chev-left')}</button>
      <button type="button" class="icon-btn add-l" data-lesson-new aria-label="درس جديد" title="درس جديد">${icon('folder-plus')}</button>
    </div>
    <div class="lhead">
      <h2>${esc(cur.name)}</h2>
      <span class="pill">${words.length}</span>
      <div class="ltools">
        <button type="button" class="icon-btn" data-lesson-sel ${words.length ? '' : 'disabled'} aria-label="تحديد الكل" title="تحديد الكل">${icon(allSel ? 'check-square' : 'square')}</button>
        <button type="button" class="icon-btn" data-lesson-quiz ${words.length > 1 ? '' : 'disabled'} aria-label="اختبار" title="اختبار">${icon('quiz')}</button>
        <button type="button" class="icon-btn" data-lesson-pdf ${words.length ? '' : 'disabled'} aria-label="PDF" title="PDF">${icon('file')}</button>
        ${cur.id !== NONE ? `
        <button type="button" class="icon-btn" data-lesson-rename aria-label="تعديل الاسم" title="تعديل الاسم">${icon('edit')}</button>
        <button type="button" class="icon-btn danger" data-lesson-del aria-label="حذف الدرس" title="حذف الدرس">${icon('trash')}</button>` : ''}
      </div>
    </div>
    ${words.length
      ? `<ul class="list">${words.map(w => rowHtml(w)).join('')}</ul>`
      : `<div class="empty sm"><div class="empty-btns"><button type="button" class="btn primary" data-add>${icon('plus')}<span>إضافة كلمة</span></button></div></div>`}`;
  const strip = main.querySelector('.ltabs');
  const on = strip.querySelector('.on');
  if (on) {
    const a = on.getBoundingClientRect();
    const b = strip.getBoundingClientRect();
    strip.scrollLeft += (a.left + a.width / 2) - (b.left + b.width / 2);
  }
}

/* ================= selection ================= */
function updateSelBar() {
  const n = ui.selected.size;
  $('#selbar').hidden = n === 0;
  document.body.classList.toggle('selecting', n > 0);
  $('#selCount').textContent = n;
  const allSel = ui.list.length > 0 && ui.list.every(id => ui.selected.has(id));
  $('#selAll').innerHTML = `${icon(allSel ? 'check-square' : 'square')}<span>${allSel ? 'إلغاء الكل' : 'تحديد الكل'}</span>`;
  const lsel = main.querySelector('[data-lesson-sel]');
  if (lsel) lsel.innerHTML = icon(allSel ? 'check-square' : 'square');
}

function syncRows() {
  $$('.row', main).forEach(r => {
    const on = ui.selected.has(r.dataset.id);
    r.classList.toggle('sel', on);
    const cb = r.querySelector('.ck input');
    if (cb) cb.checked = on;
  });
}

function toggleSelectList() {
  const allSel = ui.list.length > 0 && ui.list.every(id => ui.selected.has(id));
  ui.list.forEach(id => (allSel ? ui.selected.delete(id) : ui.selected.add(id)));
  syncRows();
  updateSelBar();
}

function onSelbarClick(e) {
  const b = e.target.closest('[data-sel]');
  if (!b) return;
  const ids = [...ui.selected];
  switch (b.dataset.sel) {
    case 'clear': ui.selected.clear(); syncRows(); updateSelBar(); break;
    case 'all': toggleSelectList(); break;
    case 'pdf': openPdf({ mode: 'selected' }); break;
    case 'move': moveFlow(ids); break;
    case 'delete': deleteFlow(ids); break;
  }
}

/* ================= main list events ================= */
function onMainClick(e) {
  const t = e.target;
  const tile = t.closest('[data-act]');
  if (tile) { homeAction(tile.dataset.act); return; }
  const row = t.closest('.row');
  if (row) {
    const w = store.getWord(row.dataset.id);
    if (!w) return;
    const say = t.closest('[data-say]');
    if (say) pronounce(say, w, say.dataset.say);
    else if (t.closest('[data-open]')) openCard(w.id);
    return;
  }
  let b;
  if ((b = t.closest('[data-jump]'))) jumpTo(b.dataset.jump);
  else if ((b = t.closest('[data-lesson]'))) setLesson(b.dataset.lesson);
  else if ((b = t.closest('[data-lnav]'))) {
    const tabs = lessonTabs();
    const i = tabs.findIndex(x => x.id === ui.lessonId) + Number(b.dataset.lnav);
    if (tabs[i]) setLesson(tabs[i].id);
  }
  else if (t.closest('[data-lesson-new]')) newLessonFlow();
  else if (t.closest('[data-lesson-sel]')) toggleSelectList();
  else if (t.closest('[data-lesson-pdf]')) openPdf({ mode: 'lesson', lessonId: ui.lessonId });
  else if (t.closest('[data-lesson-quiz]')) {
    const ws = wordsOfLesson(ui.lessonId);
    quiz.run(ws, Math.min(10, Math.max(5, ws.length)), 'mix', lessonTabs().find(x => x.id === ui.lessonId)?.name || 'اختبار');
  }
  else if (t.closest('[data-lesson-rename]')) renameLessonFlow(ui.lessonId);
  else if (t.closest('[data-lesson-del]')) deleteLessonFlow(ui.lessonId);
  else if (t.closest('[data-add-q]')) openEditor(null, ui.query);
  else if (t.closest('[data-add]')) openEditor();
  else if (t.closest('[data-cam]')) openCamera();
}

function onMainChange(e) {
  const cb = e.target.closest('.ck input');
  if (!cb) return;
  const row = cb.closest('.row');
  const id = row.dataset.id;
  if (cb.checked) ui.selected.add(id); else ui.selected.delete(id);
  row.classList.toggle('sel', cb.checked);
  updateSelBar();
}

function flash(id) {
  requestAnimationFrame(() => {
    const row = main.querySelector(`.row[data-id="${CSS.escape(id)}"]`);
    if (!row) return;
    row.classList.remove('flash');
    void row.offsetWidth;
    row.classList.add('flash');
    const r = row.getBoundingClientRect();
    if (r.top < 0 || r.bottom > innerHeight) row.scrollIntoView({ block: 'center', behavior: 'smooth' });
  });
}

/* ================= word card ================= */
function voiceChip() {
  const p = speech.getPrefs();
  const v = speech.currentVoice();
  const r = speech.RATES[p.rate];
  return `${p.human ? `<span class="hum-chip" title="صوت بشري">${icon('mic')}</span>` : ''}<span class="av ${v.g}">${v.name[0]}</span><span>${v.name}</span><span class="dot">·</span><span>${r.label}</span>`;
}

function openCard(id) {
  let curId = id;
  const s = sheet({
    cls: 'card-sheet',
    headExtra: `<button type="button" class="icon-btn" data-edit aria-label="تعديل" title="تعديل">${icon('edit')}</button>
      <button type="button" class="icon-btn danger" data-del aria-label="حذف" title="حذف">${icon('trash')}</button>`,
    onClose: () => stopAll(),
  });

  // phonetic spelling + a mark on the buttons that have a real human recording
  const showInfo = () => {
    const w = store.getWord(curId);
    if (!w) return;
    const ipa = s.body.querySelector('.wc-ipa');
    if (ipa) { ipa.textContent = w.ipa || ''; ipa.hidden = !w.ipa; }
    const human = speech.getPrefs().human;
    s.body.querySelectorAll('.say-big').forEach(b => {
      const badge = b.querySelector('.hum');
      if (badge) badge.hidden = !(human && w.rec?.[b.dataset.say]);
    });
  };
  const loadInfo = async () => {
    const w = store.getWord(curId);
    if (!w || w.rec || navigator.onLine === false) return;
    try {
      const r = await audio.lookup(w.en);
      await store.setRecInfo(w.id, { us: r.us, uk: r.uk, at: Date.now() }, r.ipa);
      if (w.id === curId) showInfo();
    } catch { /* offline: try another time */ }
  };

  const draw = () => {
    const w = store.getWord(curId);
    if (!w) { s.close(); return; }
    const ln = store.lessonName(w.lessonId);
    const pos = ui.list.indexOf(curId);
    const sayBtn = (a, en, ar) => `<button type="button" class="say-big" data-say="${a}">${icon('volume')}<span><b class="en">${en}</b><small>${ar}</small></span><span class="hum" title="صوت بشري" hidden>${icon('mic')}</span></button>`;
    s.body.innerHTML = `
      <div class="wc">
        <figure class="wc-pic" hidden><img alt=""></figure>
        <div class="wc-head">
          <div class="wc-en en" dir="ltr">${esc(w.en)}</div>
          <div class="wc-ipa en" dir="ltr" hidden></div>
        </div>
        <div class="say-row">${sayBtn('us', 'American', 'أمريكي')}${sayBtn('uk', 'British', 'بريطاني')}</div>
        <button type="button" class="voice-chip" data-voice>${voiceChip()}</button>
        <section class="wc-sec"><h3>المعاني</h3><div class="mchips">${w.ar.map(m => `<span class="mchip">${esc(m)}</span>`).join('')}</div></section>
        <div class="wc-meta">
          <section><h3>الدرس</h3><p>${ln ? esc(ln) : '—'}</p></section>
          <section><h3>تاريخ الإضافة</h3><p>${fmtDate(w.createdAt)}</p></section>
        </div>
        <section class="wc-sent">
          <button type="button" class="btn soft block" data-sent>${icon('quote')}<span>أمثلة على الكلمة</span></button>
          <div class="sent" hidden></div>
        </section>
      </div>`;
    s.setFoot(ui.list.length > 1 && pos >= 0 ? `
      <button type="button" class="btn ghost" data-nav="-1" ${pos <= 0 ? 'disabled' : ''}>${icon('chev-right')}<span>السابق</span></button>
      <span class="pos en" dir="ltr">${pos + 1} / ${ui.list.length}</span>
      <button type="button" class="btn ghost" data-nav="1" ${pos >= ui.list.length - 1 ? 'disabled' : ''}><span>التالي</span>${icon('chev-left')}</button>` : '');
    s.body.scrollTop = 0;
    showInfo();
    loadInfo();
    loadPicture();
  };

  // the word's picture, when there is one
  let picUrl = '';
  const loadPicture = async () => {
    const w = store.getWord(curId);
    if (!w) return;
    const fig = s.body.querySelector('.wc-pic');
    const url = await images.pictureFor(w);
    if (!url) return;
    if (w.id !== curId || !fig?.isConnected) { URL.revokeObjectURL(url); return; }
    if (picUrl) URL.revokeObjectURL(picUrl);
    picUrl = url;
    fig.querySelector('img').src = url;
    fig.hidden = false;
  };

  const go = d => {
    const p = ui.list.indexOf(curId) + d;
    if (ui.list[p]) { curId = ui.list[p]; stopAll(); draw(); }
  };

  draw();
  s.el.addEventListener('click', async e => {
    const t = e.target;
    const w = store.getWord(curId);
    if (!w) return;
    let b;
    if ((b = t.closest('[data-say]'))) pronounce(b, w, b.dataset.say, () => { if (w.id === curId) showInfo(); });
    else if ((b = t.closest('[data-say-ex]'))) speakWith(b, (w.examples || [])[+b.dataset.sayEx]?.en || '', b.dataset.acc);
    else if (t.closest('[data-sent]')) showExamples(s, w, false);
    else if (t.closest('[data-sent-next]')) showExamples(s, w, true);
    else if (t.closest('[data-ex-ai]')) showExamples(s, w, true, true);
    else if (t.closest('[data-voice]')) openVoice(() => { const c = s.el.querySelector('[data-voice]'); if (c) c.innerHTML = voiceChip(); });
    else if (t.closest('[data-edit]')) { s.close(); openEditor(curId); }
    else if (t.closest('[data-del]')) { if (await deleteFlow([curId])) s.close(); }
    else if ((b = t.closest('[data-nav]'))) go(Number(b.dataset.nav));
  });
  s.el.addEventListener('keydown', e => {
    if (e.target.matches('input, select, textarea')) return;
    if (e.key === 'ArrowLeft') go(1);
    else if (e.key === 'ArrowRight') go(-1);
  });
}

/** Saved examples of a word: [{ en, ar }] (older entries kept one English sentence). */
const examplesOf = w => (w.examples?.length ? w.examples : (w.sentence ? [{ en: w.sentence, ar: '' }] : []));

/**
 * Example sentences with their full Arabic translation. more = fetch new ones; smart = written by AI
 * for the word's own meanings.
 */
async function showExamples(s, w, more = false, smart = false) {
  const box = s.el.querySelector('.sent');
  const btn = s.el.querySelector('[data-sent]');
  if (!box) return;
  if (!more && !box.hidden) { box.hidden = true; btn.classList.remove('on'); return; }
  box.hidden = false;
  btn.classList.add('on');
  let list = more ? [] : examplesOf(w);
  const offline = () => {
    box.innerHTML = `<div class="sent-off"><span class="flag warn">${icon('wifi-off')}<span>غير متصل</span></span>
      <button type="button" class="icon-btn" data-sent-next aria-label="إعادة المحاولة" title="إعادة المحاولة">${icon('refresh')}</button></div>`;
    window.addEventListener('online', () => { if (box.isConnected && box.querySelector('.sent-off')) showExamples(s, w, true, smart); }, { once: true });
  };
  if (!list.length || list.some(x => !x.ar)) {
    box.innerHTML = '<div class="sent-load"><span class="spin"></span></div>';
    try {
      if (smart || (!list.length && ai.hasKey())) {
        const r = await ai.wordExamples(w.en, w.ar);
        list = r.examples;
        if (r.note) await store.patchWord(w.id, { note: r.note });
      } else if (!list.length) {
        const found = await findExamples(w.en, 3, more ? examplesOf(w).map(x => x.en) : []);
        if (found === null) { if (box.isConnected) { if (examplesOf(w).length && more) list = examplesOf(w); else { offline(); return; } } }
        else list = (found.length ? found : [await findSentence(w.en)]).filter(Boolean).map(en => ({ en, ar: '' }));
      }
      // translate anything still missing an Arabic translation
      const missing = list.filter(x => !x.ar);
      if (missing.length && navigator.onLine !== false) {
        const tr = await Promise.all(missing.map(x => translateText(x.en)));
        missing.forEach((x, i) => { x.ar = tr[i]; });
      }
    } catch (e) {
      if (!box.isConnected) return;
      if (e instanceof ai.AiError) { toast(e.message, 'err'); list = examplesOf(w); }
      else { console.warn(e); offline(); return; }
    }
    if (!box.isConnected) return;
    if (list.length && store.getWord(w.id)) await store.patchWord(w.id, { examples: list, sentence: list[0].en });
  }
  if (!box.isConnected) return;
  const note = store.getWord(w.id)?.note;
  box.innerHTML = `
    ${note ? `<p class="ex-note">${esc(note)}</p>` : ''}
    <div class="ex-list">${list.map((x, i) => `
      <div class="ex">
        <p class="ex-en en" dir="ltr">${highlight(x.en, w.en)}</p>
        ${x.ar ? `<p class="ex-ar">${esc(x.ar)}</p>` : ''}
        <div class="ex-act">
          <button type="button" class="say-sm" data-say-ex="${i}" data-acc="us">${icon('volume')}<span class="en">US</span></button>
          <button type="button" class="say-sm" data-say-ex="${i}" data-acc="uk">${icon('volume')}<span class="en">UK</span></button>
        </div>
      </div>`).join('')}</div>
    <div class="sent-act">
      <span class="spacer"></span>
      ${ai.hasKey() ? `<button type="button" class="btn sm soft" data-ex-ai>${icon('sparkle')}<span>أمثلة ذكية</span></button>` : ''}
      <button type="button" class="icon-btn" data-sent-next aria-label="أمثلة أخرى" title="أمثلة أخرى">${icon('refresh')}</button>
    </div>`;
}

/* ================= add / edit ================= */
/** "تمت إضافة 12 كلمة · الإجمالي 340" (or the single word's name). */
function addedToast(added, saved = added, word = '') {
  const total = store.state.words.length;
  if (added > 0) {
    const what = added === 1 && word ? `«${word}»` : wordsLabel(added);
    toast(`تمت إضافة ${what} · الإجمالي ${total}`, 'ok', 3800);
  } else if (saved) {
    toast(`تم تحديث ${wordsLabel(saved)} · الإجمالي ${total}`, 'ok', 3800);
  }
}

function defaultLesson() {
  if (ui.view === 'lessons' && !ui.query && ui.lessonId && ui.lessonId !== NONE && store.getLesson(ui.lessonId)) return ui.lessonId;
  const last = lsGet('q:lastLesson', '');
  return store.getLesson(last) ? last : '';
}

function openEditor(id = null, preset = '') {
  const w = id ? store.getWord(id) : null;
  let cmp = null;
  const s = sheet({ title: w ? 'تعديل الكلمة' : 'إضافة كلمة', cls: 'editor-sheet', onClose: () => cmp?.destroy() });
  s.setFoot(`${w ? '' : `<button type="button" class="btn" data-save-next>${icon('plus')}<span>حفظ وكلمة جديدة</span></button>`}
    <button type="button" class="btn primary grow" data-save>${icon('check')}<span>حفظ</span><b class="cnt"></b></button>`);
  const sync = () => {
    if (!cmp) return;
    const ok = cmp.isValid();
    s.foot.querySelectorAll('[data-save],[data-save-next]').forEach(b => { b.disabled = !ok; });
    s.foot.querySelector('.cnt').textContent = cmp.selCount || '';
  };
  cmp = new Composer({
    word: w ? w.en : preset,
    meanings: w ? w.ar : [],
    lessonId: w ? w.lessonId : defaultLesson(),
    editId: w ? w.id : null,
    onChange: sync,
  });
  s.body.appendChild(cmp.el);
  sync();
  let busy = false;
  s.foot.addEventListener('click', async e => {
    const b = e.target.closest('[data-save],[data-save-next]');
    if (!b || b.disabled || busy) return;
    busy = true;
    const v = cmp.getValue();
    try {
      const before = store.state.words.length;
      const saved = await store.saveWord(v);
      lsSet('q:lastLesson', v.lessonId);
      if (store.state.words.length > before) addedToast(1, 1, saved.en);
      else toast('تم الحفظ', 'ok');
      flash(saved.id);
      if (b.hasAttribute('data-save-next')) cmp.reset(); else s.close();
    } catch (err) {
      console.error(err);
      toast('تعذر الحفظ', 'err');
    } finally {
      busy = false;
      sync();
    }
  });
  if (!w && !preset) cmp.focus();
}

/* ================= lessons / bulk actions ================= */
async function newLessonFlow() {
  const name = await promptText({ title: 'درس جديد', value: store.nextLessonName(), placeholder: 'رقم أو اسم الدرس' });
  if (!name) return null;
  const l = await store.addLesson(name);
  if (l) {
    ui.lessonId = l.id;
    lsSet('q:lesson', l.id);
    if (ui.query) { $('#q').value = ''; ui.query = ''; document.body.classList.remove('searching'); }
    setView('lessons');
  }
  return l;
}

async function renameLessonFlow(id) {
  const l = store.getLesson(id);
  if (!l) return;
  const name = await promptText({ title: 'اسم الدرس', value: l.name });
  if (name && name !== l.name) { await store.renameLesson(id, name); toast('تم الحفظ', 'ok'); }
}

async function deleteLessonFlow(id) {
  const l = store.getLesson(id);
  if (!l) return;
  const n = wordsOfLesson(id).length;
  const buttons = n
    ? [
      { label: 'حذف الدرس فقط', value: 'keep', icon: 'folder' },
      { label: `حذف الدرس و ${n} كلمة`, value: 'all', icon: 'trash', cls: 'danger' },
      { label: 'إلغاء', value: null, cls: 'ghost' },
    ]
    : [{ label: 'حذف', value: 'keep', icon: 'trash', cls: 'danger' }, { label: 'إلغاء', value: null, cls: 'ghost' }];
  const r = await choose({ title: `حذف «${l.name}»؟`, buttons });
  if (!r) return;
  await store.deleteLesson(id, r === 'all');
  toast('تم الحذف');
}

async function deleteFlow(ids) {
  if (!ids.length) return false;
  const one = ids.length === 1 ? store.getWord(ids[0]) : null;
  const r = await choose({
    title: one ? `حذف «${one.en}»؟` : `حذف ${ids.length} كلمة؟`,
    buttons: [{ label: 'حذف', value: 'del', icon: 'trash', cls: 'danger' }, { label: 'إلغاء', value: null, cls: 'ghost' }],
  });
  if (r !== 'del') return false;
  await store.deleteWords(ids);
  ids.forEach(id => ui.selected.delete(id));
  updateSelBar();
  toast('تم الحذف');
  return true;
}

function moveFlow(ids) {
  if (!ids.length) return;
  const s = sheet({ title: `نقل ${ids.length} كلمة`, cls: 'small' });
  const draw = () => {
    s.body.innerHTML = `<div class="menu">
      ${store.state.lessons.map(l => `<button type="button" data-to="${esc(l.id)}">${icon('folder')}<span>${esc(l.name)}</span></button>`).join('')}
      <button type="button" data-to="">${icon('square')}<span>بدون درس</span></button>
      <button type="button" data-new>${icon('folder-plus')}<span>درس جديد</span></button>
    </div>`;
  };
  draw();
  s.body.addEventListener('click', async e => {
    const b = e.target.closest('[data-to],[data-new]');
    if (!b) return;
    let to = b.dataset.to ?? '';
    if (b.hasAttribute('data-new')) {
      const name = await promptText({ title: 'درس جديد', value: store.nextLessonName(), placeholder: 'رقم أو اسم الدرس' });
      if (!name) return;
      const l = await store.addLesson(name);
      if (!l) return;
      to = l.id;
    }
    await store.moveWords(ids, to);
    ui.selected.clear();
    updateSelBar();
    s.close();
    toast('تم النقل', 'ok');
  });
}

/* ================= PDF ================= */
function openPdf({ mode = 'selected', lessonId = '' } = {}) {
  const tabs = lessonTabs();
  const selN = [...ui.selected].filter(id => store.getWord(id)).length;
  if (!store.state.words.length) { toast('لا كلمات'); return; }
  if (mode === 'selected' && !selN) mode = 'all';
  const s = sheet({ title: 'تصدير PDF', cls: 'pdf-sheet' });
  s.body.innerHTML = `
    <div class="opts">
      <label class="opt"><input type="radio" name="pm" value="selected" ${selN ? '' : 'disabled'}><span class="opt-in">${icon('check-square')}<b>المحدد</b><em class="en">${selN}</em></span></label>
      <label class="opt"><input type="radio" name="pm" value="lesson" ${tabs.length ? '' : 'disabled'}><span class="opt-in">${icon('folder')}<b>درس</b>
        <select class="select" aria-label="الدرس">${tabs.map(t => `<option value="${esc(t.id)}">${esc(t.name)} (${t.n})</option>`).join('')}</select></span></label>
      <label class="opt"><input type="radio" name="pm" value="all"><span class="opt-in">${icon('book')}<b>الكل</b><em class="en">${store.state.words.length}</em></span></label>
    </div>
    <label class="field"><span>العنوان</span><input class="input" type="text" value="H&amp;M" dir="auto"></label>
    <div class="progress" hidden><div class="bar"></div></div>`;
  const radios = $$('input[name="pm"]', s.body);
  const sel = $('select', s.body);
  const radio = radios.find(r => r.value === mode && !r.disabled) || radios.find(r => !r.disabled);
  if (radio) radio.checked = true;
  if (lessonId && tabs.some(t => t.id === lessonId)) sel.value = lessonId;
  sel.addEventListener('change', () => { radios.find(r => r.value === 'lesson').checked = true; });
  sel.addEventListener('click', () => { radios.find(r => r.value === 'lesson').checked = true; });
  s.setFoot(`<button type="button" class="btn primary grow" data-export>${icon('download')}<span>تصدير PDF</span></button>`);

  s.foot.addEventListener('click', async e => {
    const btn = e.target.closest('[data-export]');
    if (!btn || btn.disabled) return;
    const m = radios.find(r => r.checked)?.value || 'all';
    let words;
    let subtitle;
    if (m === 'selected') { words = store.state.words.filter(w => ui.selected.has(w.id)); subtitle = 'كلمات مختارة'; }
    else if (m === 'lesson') { words = wordsOfLesson(sel.value); subtitle = tabs.find(t => t.id === sel.value)?.name || ''; }
    else { words = store.state.words; subtitle = 'كل الكلمات'; }
    if (!words.length) { toast('لا كلمات'); return; }
    const title = cleanWord($('.field input', s.body).value) || 'H&M';
    const prog = $('.progress', s.body);
    const bar = $('.bar', prog);
    btn.disabled = true;
    btn.innerHTML = `<span class="spin light"></span><span>تصدير PDF</span>`;
    prog.hidden = false;
    bar.style.width = '4%';
    try {
      const { exportPdf, savePdf } = await import('./pdf.js');
      const pdf = await exportPdf({
        words, title, subtitle,
        lessonName: w => store.lessonName(w.lessonId),
        onProgress: p => { bar.style.width = Math.max(4, Math.round(p * 100)) + '%'; },
      });
      const safe = s => s.replace(/[\\/:*?"<>|]+/g, ' ').trim();
      savePdf(pdf, `${safe(title)} - ${safe(subtitle) || 'PDF'} - ${today()}.pdf`);
      toast('تم التصدير', 'ok');
      s.close();
    } catch (err) {
      console.error(err);
      toast('تعذر التصدير', 'err');
      btn.disabled = false;
      btn.innerHTML = `${icon('download')}<span>تصدير PDF</span>`;
      prog.hidden = true;
    }
  });
}

/* ================= voice settings ================= */
const modelJobs = {};   // smart-voice downloads in progress: { us: { p, promise } }

function downloadModel(accent, onUpdate) {
  if (modelJobs[accent]) return modelJobs[accent].promise;
  const job = { p: 0 };
  job.promise = speech.neural.download(accent, p => { job.p = p; onUpdate?.(); })
    .then(() => { toast('تم التنزيل', 'ok'); })
    .catch(e => { console.error(e); toast(navigator.onLine === false ? 'غير متصل' : 'تعذر التنزيل', 'err'); })
    .finally(() => { delete modelJobs[accent]; onUpdate?.(); });
  modelJobs[accent] = job;
  onUpdate?.();
  return job.promise;
}

function smartRows() {
  return ['us', 'uk'].map(a => {
    const m = speech.neural.MODELS[a];
    const job = modelJobs[a];
    const state = speech.neural.isReady(a)
      ? `<span class="flag ok">${icon('check')}</span>`
      : job
        ? `<div class="progress"><div class="bar" style="width:${Math.max(3, Math.round(job.p * 100))}%"></div></div><b class="en pct">${Math.round(job.p * 100)}%</b>`
        : `<button type="button" class="btn sm" data-dl-model="${a}">${icon('download')}<span class="en">${m.mb} MB</span></button>`;
    return `<div class="smart-row" data-acc="${a}"><b class="en">${a === 'us' ? 'American' : 'British'}</b><span class="spacer"></span>${state}</div>`;
  }).join('');
}

/**
 * «اختيار الأصوات»: for each of the six voices (3 girls, 3 boys) and each accent, the user hears up to 10
 * different smart voices and keeps the one they like. Candidates go from deep (1) to high (10).
 */
function openVoicePicker(onDone) {
  const n = speech.neural;
  let accent = n.isReady('us') || !n.isReady('uk') ? 'us' : 'uk';
  let slot = speech.getPrefs().voice || 'f1';
  const s = sheet({ title: 'اختيار الأصوات', cls: 'vpick-sheet', onClose: () => { n.stop(); onDone?.(); } });
  const gender = () => (slot.startsWith('f') ? 'f' : 'm');
  const nameOf = id => speech.VOICES.find(v => v.id === id)?.name || '';
  const rate = () => speech.RATES[speech.getPrefs().rate]?.v ?? 1;
  const play = (btn, who) => {
    btn?.classList.add('playing');
    n.say(SAMPLE, accent, who, rate(), { onEnd: () => btn?.classList.remove('playing') })
      .then(ok => { if (!ok) toast('تعذر النطق', 'err'); });
  };
  const draw = () => {
    s.body.innerHTML = `
      <div class="seg vp-acc">
        <button type="button" class="${accent === 'us' ? 'on' : ''}" data-acc="us"><b class="en">American</b></button>
        <button type="button" class="${accent === 'uk' ? 'on' : ''}" data-acc="uk"><b class="en">British</b></button>
      </div>
      ${n.isReady(accent) ? (() => {
        const cands = n.CANDIDATES[accent][gender()];
        const hz = cands.map(c => c[1]);
        const lo = Math.min(...hz) - 10;
        const hi = Math.max(...hz);
        const numOf = v => { const i = n.CANDIDATES[accent][v.g].findIndex(c => c[0] === n.speakerFor(accent, v.id)); return i >= 0 ? i + 1 : '•'; };
        const tile = v => `<button type="button" class="vtile ${v.g}${slot === v.id ? ' on' : ''}" data-slot="${v.id}">
          <span class="av ${v.g}">${v.name[0]}</span><b>${v.name}</b><span class="vnum en">${numOf(v)}</span></button>`;
        const mine = n.speakerFor(accent, slot);
        const usedBy = id => speech.VOICES.find(v => v.id !== slot && v.g === gender() && n.speakerFor(accent, v.id) === id);
        return `
          <div class="vgrid">${speech.VOICES.filter(v => v.g === 'f').map(tile).join('')}</div>
          <div class="vgrid">${speech.VOICES.filter(v => v.g === 'm').map(tile).join('')}</div>
          <h3 class="sec-t vp-for"><span class="av ${gender()}">${nameOf(slot)[0]}</span>${esc(nameOf(slot))}</h3>
          <div class="vcands ${gender()}">${cands.map(([id, f0], i) => {
            const other = usedBy(id);
            return `<button type="button" class="vcand${mine === id ? ' on' : ''}" data-cand="${id}" aria-pressed="${mine === id}">
              <span class="vmeter"><i style="height:${Math.round(18 + 82 * (f0 - lo) / (hi - lo))}%"></i></span>
              <b class="en">${i + 1}</b>${other ? `<span class="vused">${esc(other.name[0])}</span>` : ''}</button>`;
          }).join('')}</div>`;
      })() : modelJobs[accent]
        ? `<div class="vp-dl"><div class="progress"><div class="bar" style="width:${Math.max(3, Math.round(modelJobs[accent].p * 100))}%"></div></div><b class="en">${Math.round(modelJobs[accent].p * 100)}%</b></div>`
        : `<div class="empty">${icon('download', 'empty-ic')}<div class="empty-btns">
          <button type="button" class="btn primary" data-dl-model="${accent}">${icon('download')}<span class="en">${n.MODELS[accent].mb} MB</span></button></div></div>`}`;
    s.setFoot(`<button type="button" class="btn" data-reset>${icon('refresh')}<span>افتراضي</span></button>
      <button type="button" class="btn primary grow" data-done>${icon('check')}<span>تم</span></button>`);
  };
  draw();
  s.el.addEventListener('click', e => {
    let b;
    if ((b = e.target.closest('[data-acc]'))) { accent = b.dataset.acc; n.stop(); draw(); }
    else if ((b = e.target.closest('[data-slot]'))) { slot = b.dataset.slot; draw(); play(s.body.querySelector(`[data-slot="${slot}"]`), slot); }
    else if ((b = e.target.closest('[data-cand]'))) {
      n.setSpeaker(accent, slot, Number(b.dataset.cand));
      draw();
      play(s.body.querySelector(`[data-cand="${b.dataset.cand}"]`), Number(b.dataset.cand));
    }
    else if (e.target.closest('[data-reset]')) { n.resetSpeakers(accent); n.stop(); draw(); toast('تم', 'ok'); }
    else if (e.target.closest('[data-done]')) s.close();
    else if ((b = e.target.closest('[data-dl-model]'))) {
      if (navigator.onLine === false) { toast('غير متصل', 'err'); return; }
      downloadModel(b.dataset.dlModel, () => { if (s.el.open) draw(); });
    }
  });
}

function openVoice(onDone) {
  let alive = true;
  const s = sheet({ title: 'النطق', cls: 'voice-sheet', onClose: () => { alive = false; onDone?.(); } });
  let accent = 'us';
  const updateRows = () => { if (!alive) return; const box = s.body.querySelector('.smart-list'); if (box) box.innerHTML = smartRows(); };
  const draw = () => {
    const p = speech.getPrefs();
    const tile = v => `<button type="button" class="vtile ${v.g}${p.voice === v.id ? ' on' : ''}" data-v="${v.id}" aria-pressed="${p.voice === v.id}">
      <span class="av ${v.g}">${v.name[0]}</span><b>${v.name}</b>${icon('check', 'vt-ic')}</button>`;
    s.body.innerHTML = `
      <div class="smart">
        <button type="button" class="human-tg smart-tg${p.smart ? ' on' : ''}" data-smart aria-pressed="${p.smart}">
          <span class="hum-ic">${icon('sparkle')}</span><b>أصوات ذكية</b><span class="sw"><i></i></span>
        </button>
        <div class="smart-list"${p.smart ? '' : ' hidden'}>${smartRows()}</div>
        ${p.smart ? `<button type="button" class="btn soft block" data-pick-voices>${icon('users')}<span>اختيار الأصوات</span></button>` : ''}
      </div>
      <div class="human-row">
        <button type="button" class="human-tg${p.human ? ' on' : ''}" data-human aria-pressed="${p.human}">
          <span class="hum-ic">${icon('mic')}</span><b>صوت بشري</b><span class="sw"><i></i></span>
        </button>
        <button type="button" class="btn" data-dl-audio title="تنزيل النطق">${icon('download')}<span>تنزيل النطق</span></button>
      </div>
      <h3 class="sec-t">بنات</h3>
      <div class="vgrid">${speech.VOICES.filter(v => v.g === 'f').map(tile).join('')}</div>
      <h3 class="sec-t">أولاد</h3>
      <div class="vgrid">${speech.VOICES.filter(v => v.g === 'm').map(tile).join('')}</div>
      <h3 class="sec-t">السرعة</h3>
      <div class="seg">${speech.RATES.map((r, i) => `<button type="button" class="${p.rate === i ? 'on' : ''}" data-r="${i}" aria-pressed="${p.rate === i}">${r.label}</button>`).join('')}</div>
      <h3 class="sec-t">تجربة</h3>
      <div class="say-row">
        <button type="button" class="say-big" data-test="us">${icon('volume')}<span><b class="en">American</b><small>أمريكي</small></span></button>
        <button type="button" class="say-big" data-test="uk">${icon('volume')}<span><b class="en">British</b><small>بريطاني</small></span></button>
      </div>`;
    if (!speech.supported) toast('النطق غير مدعوم', 'err');
  };
  draw();
  s.body.addEventListener('click', e => {
    let b;
    if (e.target.closest('[data-smart]')) { speech.setPrefs({ smart: !speech.getPrefs().smart }); draw(); }
    else if ((b = e.target.closest('[data-dl-model]'))) {
      if (navigator.onLine === false) { toast('غير متصل', 'err'); return; }
      downloadModel(b.dataset.dlModel, updateRows);
    }
    else if (e.target.closest('[data-pick-voices]')) openVoicePicker(() => { if (alive) draw(); });
    else if (e.target.closest('[data-human]')) { speech.setPrefs({ human: !speech.getPrefs().human }); draw(); }
    else if (e.target.closest('[data-dl-audio]')) downloadAudioFlow();
    else if ((b = e.target.closest('[data-v]'))) { speech.setPrefs({ voice: b.dataset.v }); draw(); speech.speak(SAMPLE, accent); }
    else if ((b = e.target.closest('[data-r]'))) { speech.setPrefs({ rate: Number(b.dataset.r) }); draw(); speech.speak(SAMPLE, accent); }
    else if ((b = e.target.closest('[data-test]'))) { accent = b.dataset.test; speakWith(b, SAMPLE, accent); }
  });
}

/* ================= keep human recordings for offline use ================= */
function downloadAudioFlow() {
  const words = store.state.words.slice();
  if (!words.length) { toast('لا كلمات'); return; }
  if (navigator.onLine === false) { toast('غير متصل', 'err'); return; }
  let stopped = false;
  const s = sheet({ title: 'تنزيل النطق', cls: 'small', onClose: () => { stopped = true; } });
  s.body.innerHTML = `
    <div class="dl-audio">
      <div class="run-count en" dir="ltr"><b data-done>0</b><span>/ ${words.length}</span></div>
      <div class="progress"><div class="bar"></div></div>
      <div class="dl-found">${icon('mic')}<b class="en" data-found>0</b></div>
    </div>`;
  s.setFoot(`<button type="button" class="btn grow" data-close>${icon('square')}<span>إيقاف</span></button>`);
  const bar = $('.bar', s.body);
  const doneEl = $('[data-done]', s.body);
  const foundEl = $('[data-found]', s.body);
  let next = 0;
  let done = 0;
  let found = 0;
  const work = async () => {
    while (!stopped && next < words.length) {
      const w = words[next++];
      let n = 0;
      try { n = await audio.fetchAll(w, (rec, ipa) => store.setRecInfo(w.id, rec, ipa)); } catch { /* skip */ }
      found += n;   // added after the await, so parallel downloads don't overwrite each other's count
      try { const u = await images.pictureFor(w); if (u) URL.revokeObjectURL(u); } catch { /* no picture */ }
      done++;
      doneEl.textContent = done;
      foundEl.textContent = found;
      bar.style.width = Math.round((done / words.length) * 100) + '%';
    }
  };
  Promise.all([work(), work(), work()]).then(() => {
    if (stopped) return;
    s.setFoot(`<button type="button" class="btn primary grow" data-close>${icon('check')}<span>تم</span></button>`);
  });
}

/* ================= menu / backup ================= */
/* ================= sidebar, home page and the actions they share ================= */
function openSide() { $('#side').classList.add('open'); $('#sideShade').hidden = false; document.documentElement.classList.add('lock'); }
function closeSide() { $('#side').classList.remove('open'); $('#sideShade').hidden = true; document.documentElement.classList.remove('lock'); }

/** The tools (sidebar «أدوات», home tiles). */
async function runMenu(m) {
  if (m === 'voice') openVoice();
  else if (m === 'ai') openAi();
  else if (m === 'sync') openSync();
  else if (m === 'bulk') openBulk();
  else if (m === 'audio') downloadAudioFlow();
  else if (m === 'lesson') newLessonFlow();
  else if (m === 'pdf') openPdf({ mode: ui.selected.size ? 'selected' : 'all' });
  else if (m === 'backup') {
    try {
      const { exportBackup } = await import('./backup.js');
      const blob = new Blob([JSON.stringify(await exportBackup(), null, 1)], { type: 'application/json' });
      downloadBlob(blob, `hm-backup-${today()}.json`);
      toast('تم الحفظ', 'ok');
    } catch (e) { console.error(e); toast('تعذر الحفظ', 'err'); }
  }
  else if (m === 'restore') $('#fileBackup').click();
  else if (m === 'install' && installEvt) {
    installEvt.prompt();
    try { await installEvt.userChoice; } catch { /* ignore */ }
    installEvt = null;
    $('#sideInstall').hidden = true;
  }
}

/** Name and sync state in the sidebar's profile block. */
function updateMe() {
  const name = sync.myName();
  $('#meName').textContent = name || 'حسابي';
  $('#meAv').innerHTML = name ? `<b>${esc([...name][0])}</b>` : icon('users');
  const g = sync.group();
  $('#meSync').textContent = g ? (g.watch ? 'متابعة صامتة' : g.code) : 'بدون مزامنة';
}

// one color per section, like the user's other apps
const HOME_SECTIONS = [
  { title: 'إضافة الكلمات', color: 'blue', tiles: [['add', 'plus', 'إضافة كلمة'], ['bulk', 'list', 'مجموعة كلمات'], ['cam', 'camera', 'تصوير'], ['img', 'image', 'صورة / PDF']] },
  { title: 'المذاكرة', color: 'green', tiles: [['v:az', 'book', 'أبجدي'], ['v:lessons', 'folder', 'الدروس'], ['v:grammar', 'scroll', 'القواعد'], ['m:lesson', 'folder-plus', 'درس جديد']] },
  { title: 'الاختبارات', color: 'teal', tiles: [['v:quiz', 'quiz', 'اختبار'], ['m:ai', 'sparkle', 'المساعد الذكي']] },
  { title: 'النطق', color: 'gold', tiles: [['m:voice', 'voice', 'النطق'], ['voices', 'users', 'اختيار الأصوات'], ['m:audio', 'mic', 'تنزيل النطق']] },
  { title: 'البيانات', color: 'purple', tiles: [['m:sync', 'cloud', 'المزامنة'], ['m:pdf', 'file', 'تصدير PDF'], ['m:backup', 'download', 'نسخة احتياطية'], ['m:restore', 'upload', 'استعادة نسخة']] },
];

function homeAction(a) {
  if (a === 'add') openEditor();
  else if (a === 'bulk') openBulk();
  else if (a === 'cam') openCamera();
  else if (a === 'img') $('#fileImg').click();
  else if (a === 'voices') openVoicePicker();
  else if (a.startsWith('v:')) setView(a.slice(2));
  else if (a.startsWith('m:')) runMenu(a.slice(2));
}

function renderHome() {
  const s = store.state;
  const qs = s.quizzes;
  const avg = qs.length ? Math.round((qs.reduce((n, q) => n + q.score / q.total, 0) / qs.length) * 100) : 0;
  const dayStart = new Date().setHours(0, 0, 0, 0);
  const todayWords = s.words.filter(w => (w.createdAt || 0) >= dayStart).length;
  const lastLesson = [...s.lessons].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
  const stat = (cls, ic, label, n, foot) => `
    <div class="stat-card ${cls}"><div class="stat-top"><span class="stat-ic">${icon(ic)}</span><b class="en">${n}</b></div>
      <span class="stat-l">${label}</span><small class="stat-f">${foot}</small></div>`;
  main.innerHTML = `
    <div class="home">
      ${HOME_SECTIONS.map(sec => `
        <section class="hsec">
          <h2 class="hsec-t">${sec.title}</h2>
          <div class="tiles c-${sec.color}">${sec.tiles.map(([act, ic, label]) => `
            <button type="button" class="tile" data-act="${act}"><span class="tile-ic">${icon(ic)}</span><span class="tile-l">${label}</span></button>`).join('')}
          </div>
        </section>`).join('')}
      <section class="hsec">
        <h2 class="hsec-t">إحصائيات</h2>
        <div class="stat-cards">
          ${stat('st-teal', 'book', 'الكلمات', s.words.length, todayWords ? `اليوم <b class="en">+${todayWords}</b>` : '&nbsp;')}
          ${stat('st-purple', 'folder', 'الدروس', s.lessons.length, lastLesson ? esc(lastLesson.name) : '&nbsp;')}
          ${stat('st-coral', 'scroll', 'القواعد', s.grammar.length, '&nbsp;')}
          ${stat('st-blue', 'trophy', 'الاختبارات', qs.length, qs.length ? `المتوسط <b class="en">${avg}%</b>` : '&nbsp;')}
        </div>
      </section>
    </div>`;
}

/**
 * Restore from a backup file: the whole file is checked first, then the user picks
 * «استعادة» (the backup's version wins) or «دمج» (both kept). Nothing is deleted, and nothing is written
 * unless everything can be written (one transaction).
 */
async function restoreBackup(file) {
  let raw;
  try { raw = JSON.parse(await file.text()); } catch { toast('الملف تالف', 'err'); return; }
  const bk = await import('./backup.js');
  let valid;
  try { valid = bk.validateBackup(raw); } catch (e) { toast(e instanceof bk.BackupError ? e.message : 'ملف غير صالح', 'err'); return; }
  const c = valid.counts;
  const bad = Object.values(valid.skipped).reduce((a, b) => a + b, 0);
  const info = [c.words && wordsLabel(c.words), c.lessons && `${c.lessons} درس`, c.grammar && `${c.grammar} قاعدة`,
    c.quizzes && `${c.quizzes} نتيجة`, c.files && `${c.files} ملف`, bad && `${bad} عنصر تالف`].filter(Boolean).join(' · ');
  const mode = await choose({
    title: 'استعادة نسخة احتياطية',
    info,
    buttons: [
      { label: 'استعادة', value: 'restore', icon: 'upload', cls: 'primary' },
      { label: 'دمج', value: 'merge', icon: 'list' },
      { label: 'إلغاء', value: null, cls: 'ghost' },
    ],
  });
  if (!mode) return;
  try {
    const r = await bk.importBackup(valid, mode);
    const parts = [r.added && `+${wordsLabel(r.added)}`, r.updated && `${r.updated} تحديث`, r.skipped && `${r.skipped} تالف`].filter(Boolean);
    toast(parts.length ? parts.join(' · ') : 'لا جديد', 'ok', 4200);
  } catch (e) {
    console.error(e);
    toast('تعذرت الاستعادة، لم يتغير شيء', 'err', 4200);
  }
}

/* ================= camera ================= */
function openCamera() {
  const touch = matchMedia('(pointer: coarse)').matches;
  if (touch || !navigator.mediaDevices?.getUserMedia) { $('#fileCam').click(); return; }
  let stream = null;
  let facing = 'environment';
  const stop = () => { stream?.getTracks().forEach(t => t.stop()); stream = null; };
  const s = sheet({ title: 'تصوير', cls: 'cam-sheet', onClose: stop });
  s.body.innerHTML = `<div class="cam"><video playsinline autoplay muted></video><div class="cam-err" hidden>${icon('camera', 'empty-ic')}</div></div>`;
  s.setFoot(`<button type="button" class="icon-btn lg" data-flip aria-label="تبديل الكاميرا" title="تبديل الكاميرا">${icon('flip')}</button>
    <button type="button" class="shutter" data-shot aria-label="تصوير" title="تصوير"></button>
    <button type="button" class="icon-btn lg" data-file aria-label="تحميل صورة" title="تحميل صورة">${icon('image')}</button>`);
  const video = $('video', s.body);
  const err = $('.cam-err', s.body);
  const start = async () => {
    stop();
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false });
      if (!s.el.open) { stop(); return; }
      video.srcObject = stream;
      err.hidden = true;
      await video.play().catch(() => {});
    } catch (e) {
      console.warn(e);
      err.hidden = false;
      toast('الكاميرا غير متاحة', 'err');
    }
  };
  s.foot.addEventListener('click', async e => {
    if (e.target.closest('[data-flip]')) { facing = facing === 'environment' ? 'user' : 'environment'; start(); }
    else if (e.target.closest('[data-file]')) { s.close(); $('#fileImg').click(); }
    else if (e.target.closest('[data-shot]')) {
      if (!video.videoWidth) return;
      const c = document.createElement('canvas');
      c.width = video.videoWidth;
      c.height = video.videoHeight;
      c.getContext('2d').drawImage(video, 0, 0);
      const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.92));
      s.close();
      if (blob) startImport([new File([blob], 'camera.jpg', { type: 'image/jpeg' })]);
    }
  });
  start();
}

/* ================= import from images / PDF ================= */
const BATCH = 20;
const isPdfFile = f => f.type === 'application/pdf' || /\.pdf$/i.test(f.name || '');

/** Words/phrases from a typed or pasted list: one per line or separated by commas. */
function entriesFromText(text, lang, extractWords) {
  const out = [];
  const seen = new Set();
  const push = it => { const k = normAny(it.word); if (k && !seen.has(k)) { seen.add(k); out.push(it); } };
  for (const part of String(text).split(/[\n\r,،;؛\t]+/)) {
    const p = cleanWord(part.replace(/^[\s\d.)\-•*]+/, ''));   // drop list numbering / bullets
    if (!p || !/[A-Za-zء-ي]/.test(p)) continue;
    if (p.split(' ').length <= 3) push({ word: lang === 'eng' && !/^[A-Z]{2,5}$/.test(p) ? p.toLowerCase() : p, conf: 100, stop: false });
    else extractWords({ text: p }, lang).forEach(push);
  }
  return out;
}

function openBulk() {
  const s = sheet({ title: 'إضافة مجموعة كلمات', cls: 'bulk-sheet' });
  s.body.innerHTML = `<textarea class="input bulk-in" dir="auto" rows="10" spellcheck="false" placeholder="apple&#10;book, pencil&#10;take off"></textarea>`;
  const ta = $('textarea', s.body);
  const count = () => String(ta.value).split(/[\n\r,،;؛\t]+/).map(cleanWord).filter(x => /[A-Za-zء-ي]/.test(x)).length;
  const sync = () => {
    const n = count();
    s.foot.querySelectorAll('[data-go]').forEach(b => { b.disabled = !n; });
    s.foot.querySelector('.cnt').textContent = n || '';
  };
  s.setFoot(`${ai.hasKey() ? `<button type="button" class="btn" data-go="ai" disabled>${icon('sparkle')}<span>ترجمة ذكية</span></button>` : ''}
    <button type="button" class="btn primary grow" data-go="plain" disabled>${icon('check')}<span>ترجمة</span><b class="cnt"></b></button>`);
  ta.addEventListener('input', sync);
  s.foot.addEventListener('click', e => {
    const b = e.target.closest('[data-go]');
    if (!b || b.disabled) return;
    const text = ta.value;
    s.close();
    if (b.dataset.go === 'ai') aiSmartAdd(text); else startImport([], { text });
  });
  ta.focus();
}

/* ================= sync with a group of devices ================= */
function showSyncDot(st) {
  updateMe();
  const b = $('#btnMenu');
  const inGroup = !!sync.group();
  b.classList.toggle('has-dot', inGroup);
  b.dataset.sync = !inGroup ? '' : st.state === 'error' ? 'err' : st.state === 'offline' ? 'off' : st.state === 'syncing' || st.pending ? 'busy' : 'ok';
}

const syncText = st => {
  const t = st.state === 'syncing' ? 'جارٍ المزامنة…'
    : st.state === 'offline' ? 'غير متصل'
      : st.state === 'error' ? 'تعذرت المزامنة'
        : st.last ? `آخر مزامنة ${new Date(st.last).toLocaleTimeString('ar-EG-u-nu-latn', { hour: 'numeric', minute: '2-digit' })}` : '—';
  return st.pending ? `${t} · في الانتظار ${st.pending}` : t;
};

function openSync() {
  let unsub = null;
  const s = sheet({ title: 'المزامنة', cls: 'sync-sheet', onClose: () => unsub?.() });
  const busy = on => s.el.querySelectorAll('.btn').forEach(b => { b.disabled = on; });
  const draw = () => {
    if (!sync.isConfigured()) {
      s.body.innerHTML = `<div class="empty">${icon('cloud', 'empty-ic')}<p>غير مُعدّة</p></div>`;
      s.setFoot('');
      return;
    }
    const g = sync.group();
    if (!g) {
      s.setTitle('المزامنة');
      s.body.innerHTML = `
        <div class="sync-choice">
          <label class="field sync-me"><span>اسمك</span><input class="input" type="text" dir="auto" maxlength="40" data-me value="${esc(sync.myName())}" placeholder="${esc('مثلاً: منى')}"></label>
          <section class="q-card"><h3 class="sec-t">مجموعة جديدة</h3>
            <input class="input" type="text" dir="auto" data-gname value="H&amp;M" aria-label="اسم المجموعة">
            <button type="button" class="btn primary block" data-create>${icon('plus')}<span>إنشاء مجموعة</span></button></section>
          <section class="q-card"><h3 class="sec-t">الانضمام بكود</h3>
            <input class="input en code-in" type="text" dir="ltr" maxlength="6" placeholder="ABC234" autocapitalize="characters" autocomplete="off" spellcheck="false" data-code aria-label="الكود">
            <button type="button" class="btn block" data-join>${icon('users')}<span>انضمام</span></button></section>
        </div>`;
      s.setFoot('');
      return;
    }
    s.setTitle(g.name);
    // a silent follower's device: only receives, so its name is never shown anywhere
    s.body.innerHTML = `
      <div class="sync-group">
        ${g.watch ? `<span class="sync-watch">${icon('eye')}<span>متابعة صامتة</span></span>` : ''}
        <span class="lbl">كود المجموعة</span>
        <button type="button" class="sync-code en" data-copy title="نسخ" dir="ltr"><span>${esc(g.code)}</span>${icon('copy')}</button>
        <div class="sync-stats">
          <div>${icon('users')}<b class="en" data-members>…</b></div>
          <div>${icon('cloud')}<span data-st>${esc(syncText(sync.getStatus()))}</span></div>
          <div data-files${sync.getStatus().files.pending ? '' : ' hidden'}>${icon('paperclip')}<b class="en" data-files-n>${sync.getStatus().files.pending}</b>
            <button type="button" class="btn sm ghost" data-retry-files${sync.getStatus().files.failed ? '' : ' hidden'}>${icon('refresh')}<span>إعادة المحاولة</span></button></div>
        </div>
        ${g.watch ? '' : `<label class="field sync-me"><span>اسمك</span><input class="input" type="text" dir="auto" maxlength="40" data-me value="${esc(sync.myName())}" placeholder="${esc('مثلاً: منى')}"></label>`}
      </div>`;
    s.setFoot(`<button type="button" class="btn" data-leave>${icon('x')}<span>مغادرة</span></button>
      <button type="button" class="btn primary grow" data-now>${icon('refresh')}<span>مزامنة الآن</span></button>`);
    sync.memberCount().then(n => { const el = s.body.querySelector('[data-members]'); if (el) el.textContent = n || '—'; });
  };
  unsub = sync.onStatus(st => {
    const el = s.body.querySelector('[data-st]');
    if (el) el.textContent = syncText(st);
    // grammar attachments still waiting (or failing) to upload / download
    const f = s.body.querySelector('[data-files]');
    if (f) {
      f.hidden = !st.files.pending;
      f.querySelector('[data-files-n]').textContent = st.files.pending;
      f.querySelector('[data-retry-files]').hidden = !st.files.failed;
    }
  });

  // create / join; watch = silent follower
  // what is already on this device is shared only if the user says so (1.2: no longer automatic)
  const askShare = async watch => {
    if (watch) return false;
    const n = sync.localCounts();
    const parts = [n.words && wordsLabel(n.words), n.lessons && `${n.lessons} درس`, n.grammar && `${n.grammar} قاعدة`, n.quizzes && `${n.quizzes} نتيجة`].filter(Boolean);
    if (!parts.length) return false;
    const r = await choose({
      title: 'مشاركة محتوى الجهاز؟',
      info: parts.join(' · '),
      buttons: [
        { label: 'مشاركة', value: 'yes', icon: 'users', cls: 'primary' },
        { label: 'بدون مشاركة', value: 'no', icon: 'x' },
        { label: 'إلغاء', value: null, cls: 'ghost' },
      ],
    });
    return r === null ? null : r === 'yes';
  };
  // create / join; watch = silent follower
  const enter = async (b, watch) => {
    if (b.matches('[data-create]')) {
      if (navigator.onLine === false) { toast('غير متصل', 'err'); return; }
      const share = await askShare(watch);
      if (share === null) return;
      busy(true);
      try { await sync.createGroup(s.body.querySelector('[data-gname]').value, { watch, share }); toast(watch ? 'متابعة صامتة' : 'تم إنشاء المجموعة', 'ok'); draw(); }
      catch (err) { console.warn(err); toast('تعذر الإنشاء', 'err'); }
      busy(false);
    } else {
      const code = s.body.querySelector('[data-code]').value.trim();
      if (code.length < 6) { s.body.querySelector('[data-code]').focus(); return; }
      if (navigator.onLine === false) { toast('غير متصل', 'err'); return; }
      const share = await askShare(watch);
      if (share === null) return;
      busy(true);
      try { await sync.joinGroup(code, { watch, share }); toast(watch ? 'متابعة صامتة' : 'تم الانضمام', 'ok'); draw(); }
      catch (err) { console.warn(err); toast(/not found|P0002/.test(err.message + err.code) ? 'الكود غير صحيح' : 'تعذر الانضمام', 'err'); }
      busy(false);
    }
  };
  // press and hold «إنشاء مجموعة» or «انضمام» (about a second) = silent follower; nothing on the screen points to it
  const ENTER = '[data-create],[data-join]';
  let holdTimer = null;
  let held = null;
  const stopHold = () => { clearTimeout(holdTimer); holdTimer = null; s.el.querySelector('.holding')?.classList.remove('holding'); };
  s.el.addEventListener('pointerdown', e => {
    const b = e.target.closest(ENTER);
    if (!b || b.disabled || (e.button !== undefined && e.button > 0)) return;
    stopHold();
    held = null;
    b.classList.add('holding');
    holdTimer = setTimeout(() => { stopHold(); held = b; navigator.vibrate?.(40); enter(b, true); }, 1100);
  });
  for (const ev of ['pointerup', 'pointercancel']) s.el.addEventListener(ev, stopHold);
  s.el.addEventListener('pointerout', e => { const b = e.target.closest(ENTER); if (b && !b.contains(e.relatedTarget)) stopHold(); });
  s.el.addEventListener('contextmenu', e => { if (e.target.closest(ENTER)) e.preventDefault(); });

  s.el.addEventListener('click', async e => {
    const t = e.target;
    const b = t.closest(ENTER);
    if (b) {
      if (held === b) { held = null; return; }   // the click that ends a long press
      enter(b, false);
    } else if (t.closest('[data-copy]')) {
      const code = sync.group()?.code || '';
      if (await copyText(code, s.el)) toast('تم النسخ', 'ok');
      else showToCopy('كود المجموعة', code);    // copying is blocked here: show it selected, to copy by hand
    } else if (t.closest('[data-now]')) {
      sync.syncNow();
    } else if (t.closest('[data-leave]')) {
      const r = await choose({ title: 'مغادرة المجموعة؟', buttons: [{ label: 'مغادرة', value: 'ok', icon: 'x', cls: 'danger' }, { label: 'إلغاء', value: null, cls: 'ghost' }] });
      if (r !== 'ok') return;
      busy(true);
      try { await sync.leaveGroup(); toast('تمت المغادرة', 'ok'); }
      catch (err) { console.warn(err); toast(err.kind === 'offline' || navigator.onLine === false ? 'غير متصل' : 'تعذرت المغادرة', 'err'); }
      busy(false);
      showSyncDot(sync.getStatus());
      draw();
    } else if (t.closest('[data-retry-files]')) {
      sync.retryFiles();
    }
  });
  s.el.addEventListener('input', e => {
    if (e.target.matches('[data-code]')) e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
    else if (e.target.matches('[data-me]')) { sync.setMyName(e.target.value); updateMe(); }   // shown on this device's quiz results
  });
  draw();
}

/* ================= AI (Gemini / ChatGPT / Claude) ================= */
/** Simple marks for the three companies (plain shapes, not their logos). */
const AI_MARK = {
  gemini: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2c.6 5.2 4.8 9.4 10 10-5.2.6-9.4 4.8-10 10-.6-5.2-4.8-9.4-10-10 5.2-.6 9.4-4.8 10-10z" fill="currentColor"/></svg>',
  openai: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v8a2.5 2.5 0 0 1-2.5 2.5H10l-4.5 4v-4A2.5 2.5 0 0 1 4 13.5z" fill="currentColor"/><circle cx="9" cy="9.5" r="1.3" fill="#fff"/><circle cx="12" cy="9.5" r="1.3" fill="#fff"/><circle cx="15" cy="9.5" r="1.3" fill="#fff"/></svg>',
  claude: '<svg viewBox="0 0 24 24" aria-hidden="true"><g stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4"/></g></svg>',
};

/** Text in any form (list, paragraph, Arabic words…) → the AI prepares meanings + examples → review → save. */
async function aiSmartAdd(text) {
  if (!ai.hasKey()) { openAi(); return; }
  let alive = true;
  const s = sheet({ title: 'ترجمة ذكية', cls: 'small', onClose: () => { alive = false; } });
  s.body.innerHTML = `<div class="dl-audio"><span class="spin big"></span><div class="progress"><div class="bar" style="width:6%"></div></div></div>`;
  try {
    const r = await ai.extractWords(text, p => { const bar = s.body.querySelector('.bar'); if (bar) bar.style.width = Math.max(6, Math.round(p * 100)) + '%'; });
    if (!alive) return;
    s.close();
    if (!r.words.length) { toast('لا كلمات', 'err'); return; }
    const lessonId = r.lesson ? (await store.addLesson(r.lesson))?.id || '' : '';
    startImport([], { items: r.words, lessonId });
  } catch (e) {
    if (!alive) return;
    s.close();
    toast(e.message || 'تعذر الطلب', 'err');
    if (e.kind === 'key') openAi(true);
  }
}

let chatHistory = [];   // the tutor conversation of this session: [{ role, content }]

function openAi(keyFirst = false) {
  let alive = true;
  let tab = lsGet('q:aiTab', 'add') === 'ask' ? 'ask' : 'add';
  const s = sheet({ title: 'المساعد الذكي', cls: 'ai-sheet wide', onClose: () => { alive = false; } });

  // 1) which company — three big buttons (shown until a key is saved, and from «تغيير»)
  const drawPick = () => {
    s.setTitle('المساعد الذكي');
    s.body.innerHTML = `
      <div class="ai-pick">${ai.PROVIDER_ORDER.map(p => `
        <button type="button" class="ai-co ai-${p}${ai.provider() === p && ai.hasKey(p) ? ' on' : ''}" data-pick="${p}">
          <span class="ai-mark">${AI_MARK[p]}</span>
          <b class="en">${ai.PROVIDERS[p].name}</b>
          ${ai.PROVIDERS[p].free ? '<span class="ai-free">مجاني</span>' : ''}
          ${ai.hasKey(p) ? `<span class="ai-has">${icon('check')}</span>` : ''}
        </button>`).join('')}
      </div>`;
    s.setFoot(ai.hasKey() ? `<button type="button" class="btn grow" data-key-back>${icon('chev-right')}<span>رجوع</span></button>` : '');
  };

  // 2) that company's key
  const drawKey = (p = ai.provider()) => {
    if (!p) { drawPick(); return; }
    const info = ai.PROVIDERS[p];
    s.setTitle(`مفتاح ${info.name}`);
    s.body.innerHTML = `
      <div class="ai-key">
        <div class="ai-logo ai-${p}">${AI_MARK[p]}</div>
        <label class="field"><span>API Key</span>
          <input class="input en" type="password" dir="ltr" placeholder="${esc(info.hint)}" autocomplete="off" spellcheck="false" data-key-in data-p="${p}"></label>
        <a class="ai-link en" href="${esc(info.link)}" target="_blank" rel="noopener">${esc(info.link.replace(/^https:\/\//, ''))}</a>
      </div>`;
    s.setFoot(`<button type="button" class="btn" data-pick-open>${icon('chev-right')}<span>تغيير</span></button>
      ${ai.hasKey(p) ? `<button type="button" class="btn" data-key-del data-p="${p}">${icon('trash')}<span>حذف المفتاح</span></button>` : ''}
      <button type="button" class="btn primary grow" data-key-save>${icon('check')}<span>حفظ وتجربة</span></button>`);
    s.body.querySelector('[data-key-in]').focus();
  };

  const drawHome = () => {
    s.setTitle('المساعد الذكي');
    s.body.innerHTML = `
      <div class="ai-top">
        <div class="seg mini ai-tabs">
          <button type="button" class="${tab === 'add' ? 'on' : ''}" data-tab="add">${icon('list')}<span>إضافة ذكية</span></button>
          <button type="button" class="${tab === 'ask' ? 'on' : ''}" data-tab="ask">${icon('quote')}<span>اسأل المعلم</span></button>
        </div>
        <span class="spacer"></span>
        <button type="button" class="ai-cur ai-${ai.provider()}" data-pick-open title="تغيير"><span class="ai-mark">${AI_MARK[ai.provider()] || ''}</span><span class="en">${esc(ai.providerName())}</span><span class="ai-cur-ch">تغيير</span></button>
      </div>
      <div class="ai-pane"></div>`;
    const pane = s.body.querySelector('.ai-pane');
    if (tab === 'add') {
      pane.innerHTML = `<textarea class="input ai-text" dir="auto" rows="11" spellcheck="false" placeholder="apple, borrow, take off&#10;الدرس 3: …&#10;Once upon a time…"></textarea>`;
      s.setFoot(`<button type="button" class="btn primary grow" data-smart-add>${icon('sparkle')}<span>ترجمة ذكية</span></button>`);
      pane.querySelector('textarea').focus();
    } else {
      pane.innerHTML = `
        <div class="chat">${chatHistory.length ? chatHistory.map(m => bubble(m.role, m.content)).join('') : `
          <div class="chat-hints">${['اشرح لي قاعدة المضارع البسيط', 'صحّح جملتي: ', 'اعمل جمل بكلماتي', 'اختبرني في كلماتي'].map(h => `<button type="button" class="chip" data-hint="${esc(h)}">${esc(h)}</button>`).join('')}</div>`}</div>`;
      s.setFoot(`${chatHistory.length ? `<button type="button" class="icon-btn" data-chat-new aria-label="محادثة جديدة" title="محادثة جديدة">${icon('refresh')}</button>` : ''}
        <textarea class="input chat-in" dir="auto" rows="1" placeholder="اكتب سؤالك…"></textarea>
        <button type="button" class="btn primary icon-only" data-send aria-label="إرسال" title="إرسال">${icon('send')}</button>`);
      scrollChat();
    }
  };
  const bubble = (role, text) => `<div class="msg ${role}">${role === 'assistant' ? grammar.formatBody(text) : `<p dir="auto">${esc(text)}</p>`}</div>`;
  const scrollChat = () => { s.body.scrollTop = s.body.scrollHeight; };

  const send = async () => {
    const input = s.foot.querySelector('.chat-in');
    const q = cleanWord(input?.value || '');
    if (!q || s.foot.querySelector('[data-send]').disabled) return;
    chatHistory.push({ role: 'user', content: q });
    const box = s.body.querySelector('.chat');
    box.querySelector('.chat-hints')?.remove();
    box.insertAdjacentHTML('beforeend', bubble('user', q) + `<div class="msg assistant pending"><span class="spin"></span></div>`);
    const live = box.lastElementChild;
    input.value = '';
    s.foot.querySelector('[data-send]').disabled = true;
    scrollChat();
    try {
      const answer = await ai.chat(chatHistory, {
        words: store.state.words,
        onText: t => { if (alive) { live.classList.remove('pending'); live.innerHTML = grammar.formatBody(t); scrollChat(); } },
      });
      chatHistory.push({ role: 'assistant', content: answer });
      if (alive) { live.classList.remove('pending'); live.innerHTML = grammar.formatBody(answer); }
    } catch (e) {
      chatHistory.pop();
      if (alive) { live.remove(); toast(e.message || 'تعذر الطلب', 'err'); if (e.kind === 'key') drawKey(); }
    } finally {
      const b = s.foot.querySelector('[data-send]');
      if (b) b.disabled = false;
      scrollChat();
    }
  };

  s.el.addEventListener('click', async e => {
    const t = e.target;
    let b;
    if ((b = t.closest('[data-tab]'))) { tab = b.dataset.tab; lsSet('q:aiTab', tab); drawHome(); }
    else if (t.closest('[data-pick-open]')) drawPick();
    else if ((b = t.closest('[data-pick]'))) {
      const p = b.dataset.pick;
      if (ai.hasKey(p)) { ai.setProvider(p); drawHome(); refreshAiButton(); } else drawKey(p);
    }
    else if (t.closest('[data-key-back]')) drawHome();
    else if ((b = t.closest('[data-key-del]'))) { ai.clearKey(b.dataset.p); toast('تم الحذف'); refreshAiButton(); drawKey(b.dataset.p); }
    else if ((b = t.closest('[data-key-save]'))) {
      const input = s.body.querySelector('[data-key-in]');
      const k = input?.value.trim();
      if (!k) { input?.focus(); return; }
      const p = input.dataset.p;
      const before = ai.provider();
      b.disabled = true;
      b.innerHTML = '<span class="spin"></span>';
      ai.setProvider(p);
      ai.setKey(k, p);
      try { await ai.test(); toast('المفتاح يعمل', 'ok'); refreshAiButton(); if (alive) drawHome(); }
      catch (err) {
        toast(err.message || 'تعذر الاتصال', 'err');
        if (err.kind === 'key') { ai.clearKey(p); if (before && before !== p) ai.setProvider(before); }
      } finally {
        if (b.isConnected) { b.disabled = false; b.innerHTML = `${icon('check')}<span>حفظ وتجربة</span>`; }
      }
    } else if (t.closest('[data-smart-add]')) {
      const text = s.body.querySelector('.ai-text')?.value || '';
      if (!cleanWord(text)) return;
      s.close();
      aiSmartAdd(text);
    } else if ((b = t.closest('[data-hint]'))) {
      const input = s.foot.querySelector('.chat-in');
      input.value = b.dataset.hint;
      input.focus();
    } else if (t.closest('[data-send]')) send();
    else if (t.closest('[data-chat-new]')) { chatHistory = []; drawHome(); }
  });
  s.el.addEventListener('keydown', e => {
    if (e.target.matches('.chat-in') && e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
  });
  if (keyFirst || !ai.hasKey()) drawKey(); else drawHome();
}

/** The ✨ button in the header shows the chosen company's mark once a key is saved. */
function refreshAiButton() {
  const b = $('#btnAi');
  if (!b) return;
  const p = ai.hasKey() ? ai.provider() : '';
  b.classList.toggle('ready', !!p);
  b.title = p ? `المساعد الذكي · ${ai.providerName(p)}` : 'المساعد الذكي';
}

function startImport(files, { text = '', items: preset = null, lessonId: presetLesson = '' } = {}) {
  const fromItems = Array.isArray(preset) && preset.length > 0;   // entries prepared by AI
  const fromText = fromItems || !!cleanWord(text);
  const startCount = store.state.words.length;
  let lang = fromText
    ? ((text.match(/[ء-ي]/g) || []).length > (text.match(/[A-Za-z]/g) || []).length ? 'ara' : 'eng')
    : (lsGet('q:ocrLang', 'eng') === 'ara' ? 'ara' : 'eng');
  const firstImage = files.find(f => !isPdfFile(f));
  const thumbUrl = firstImage ? URL.createObjectURL(firstImage) : '';
  const thumbHtml = cls => (thumbUrl ? `<img class="${cls}" src="${thumbUrl}" alt="">` : `<span class="${cls} pdf-thumb">${icon(fromText ? 'list' : 'file')}</span>`);
  const single = files.length === 1 && isPdfFile(files[0]) ? files[0] : null;
  let singleDoc = null;
  let range = null;          // { from, to } for a single multi-page PDF
  let items = [];            // { word, conf, stop, exists, on, removed }
  let composers = [];
  let queue = [];
  let pos = 0;
  let savedTotal = 0;
  let step = '';
  let runId = 0;
  let stopAsked = false;

  const unsub = store.onChange(d => { if (d.type === 'lessons') fillAll($('.all-lesson', s.body)?.value || ''); });
  const s = sheet({
    title: 'استيراد الكلمات',
    cls: 'ocr-sheet wide',
    onClose: () => {
      runId++;
      unsub();
      if (thumbUrl) URL.revokeObjectURL(thumbUrl);
      composers.forEach(c => c.destroy());
      singleDoc?.destroy?.();
      if (savedTotal) addedToast(store.state.words.length - startCount, savedTotal);
    },
  });

  const existsWord = w => (lang === 'ara'
    ? store.state.words.some(x => x.ar.some(m => normAr(m) === normAr(w)))
    : !!store.findByEn(w));

  const langSeg = () => `<div class="seg mini" role="group" aria-label="لغة الكلمات">
      <button type="button" class="${lang === 'eng' ? 'on' : ''} en" data-lang="eng">EN</button>
      <button type="button" class="${lang === 'ara' ? 'on' : ''}" data-lang="ara">ع</button>
    </div>`;

  /* ---- a typed / pasted list: no reading step ---- */
  async function textStep() {
    if (fromItems) {
      items = preset.map(it => {
        const exists = !!store.findByEn(it.en);
        return {
          word: it.en, conf: 100, stop: false, exists, on: true, removed: false,
          ar: it.ar || [], examples: it.example ? [{ en: it.example, ar: it.example_ar || '' }] : [],
        };
      });
      pickStep();
      return;
    }
    const { extractWords } = await import('./ocr.js');
    items = entriesFromText(text, lang, extractWords).map(it => {
      const exists = existsWord(it.word);
      return { ...it, exists, on: !exists, removed: false };
    });
    pickStep();
  }

  /* ---- step 0: page range for one long PDF ---- */
  async function begin() {
    if (fromText) { textStep(); return; }
    if (!single) { runStep(); return; }
    step = 'open';
    s.body.innerHTML = '<div class="ocr-run"><span class="spin"></span></div>';
    try {
      const { openPdf } = await import('./ocr.js');
      singleDoc = await openPdf(single);
    } catch (e) {
      console.error(e);
      if (s.el.open) s.body.innerHTML = `<div class="empty">${icon('alert', 'empty-ic')}<p>${esc(single.name)}</p></div>`;
      return;
    }
    if (!s.el.open) return;
    const n = singleDoc.numPages;
    if (n < 2) { range = { from: 1, to: 1 }; runStep(); return; }
    step = 'range';
    s.setTitle(single.name);
    s.body.innerHTML = `
      <div class="pdf-info">${thumbHtml('pdf-big')}<div><b class="en" dir="ltr">${n}</b><span>صفحة</span></div></div>
      <div class="range">
        <label class="field"><span>من صفحة</span><input class="input en" type="number" inputmode="numeric" min="1" max="${n}" value="${range?.from || 1}" data-from></label>
        <label class="field"><span>إلى صفحة</span><input class="input en" type="number" inputmode="numeric" min="1" max="${n}" value="${range?.to || n}" data-to></label>
      </div>
      <div class="range-lang"><span class="lbl">لغة الكلمات</span>${langSeg()}</div>`;
    s.setFoot(`<button type="button" class="btn primary grow" data-start>${icon('check')}<span>ابدأ</span></button>`);
  }

  function readRange() {
    const n = singleDoc.numPages;
    const clamp = v => Math.min(n, Math.max(1, parseInt(v, 10) || 1));
    let from = clamp($('[data-from]', s.body)?.value);
    let to = clamp($('[data-to]', s.body)?.value);
    if (from > to) [from, to] = [to, from];
    range = { from, to };
  }

  /* ---- step 1: read every page / image ---- */
  async function runStep() {
    if (fromText) { textStep(); return; }   // e.g. after switching EN / ع
    step = 'run';
    const id = ++runId;
    stopAsked = false;
    s.setTitle('قراءة الكلمات');
    s.body.innerHTML = `
      <div class="ocr-run">
        ${thumbUrl && files.length === 1 ? `<img class="ocr-img" src="${thumbUrl}" alt="">` : thumbHtml('pdf-big')}
        <div class="run-label en" dir="ltr">…</div>
        <div class="progress"><div class="bar" style="width:2%"></div></div>
        <div class="run-count"><b class="en">0</b><span>كلمة</span></div>
      </div>`;
    s.setFoot(`<button type="button" class="btn grow" data-stop>${icon('square')}<span>إيقاف</span></button>`);
    const bar = $('.bar', s.body);
    const label = $('.run-label', s.body);
    const count = $('.run-count b', s.body);
    let ocr = null;
    let failed = 0;
    let done = 0;
    try {
      const mod = await import('./ocr.js');
      const col = new mod.WordCollector();
      // list the work: every page of every PDF, every image
      const units = [];
      for (const f of files) {
        if (isPdfFile(f)) {
          const doc = f === single && singleDoc ? singleDoc : await mod.openPdf(f).catch(() => null);
          if (!doc) { failed++; continue; }
          const from = f === single && range ? range.from : 1;
          const to = f === single && range ? range.to : doc.numPages;
          for (let p = from; p <= to; p++) units.push({ doc, page: p, last: to });
        } else {
          units.push({ file: f });
        }
        if (id !== runId) return;
      }
      const images = units.filter(u => u.file).length;
      let imageNo = 0;
      for (const u of units) {
        if (id !== runId || stopAsked) break;
        const unitStart = done;
        const setBar = frac => { bar.style.width = Math.max(2, Math.round(((unitStart + frac) / units.length) * 100)) + '%'; };
        label.textContent = u.doc ? `${u.page} / ${u.last}` : `${++imageNo} / ${images}`;
        try {
          if (u.doc) {
            const text = await mod.pdfPageText(u.doc, u.page);
            if (text) col.add(mod.extractWords({ text }, lang));
            else {
              const img = await mod.pdfPageImage(u.doc, u.page);
              ocr ||= await mod.createOcr(lang);
              col.add(mod.extractWords(await ocr.read(img, setBar), lang));
            }
          } else {
            const img = await mod.prepareImage(u.file);
            ocr ||= await mod.createOcr(lang);
            col.add(mod.extractWords(await ocr.read(img, setBar), lang));
          }
        } catch (e) {
          console.warn(e);
          failed++;
        }
        done++;
        setBar(0);
        count.textContent = col.list.length;
        await new Promise(r => setTimeout(r));
      }
      if (id !== runId || !s.el.open) return;
      items = col.list.map(it => {
        const exists = existsWord(it.word);
        return { ...it, exists, on: !it.stop && !exists, removed: false };
      });
      if (!items.length && failed) throw new Error('nothing read');
      pickStep();
    } catch (e) {
      console.error(e);
      if (id !== runId || !s.el.open) return;
      s.setFoot('');
      s.body.innerHTML = `<div class="empty">${icon('alert', 'empty-ic')}<div class="empty-btns">
        <button type="button" class="btn primary" data-retry>${icon('refresh')}<span>إعادة المحاولة</span></button></div></div>`;
    } finally {
      ocr?.stop();
    }
  }

  /* ---- step 2: choose words (untick or remove what is not needed) ---- */
  function pickStep() {
    step = 'pick';
    s.setTitle('الكلمات');
    const live = items.filter(i => !i.removed);
    s.body.innerHTML = `
      <div class="ocr-tools">
        ${thumbHtml('ocr-thumb')}
        ${langSeg()}
        <div class="ow-filter"><span>${icon('search')}</span><input type="search" dir="auto" placeholder="بحث" aria-label="بحث" autocomplete="off" spellcheck="false" data-filter></div>
        <span class="spacer"></span>
        <button type="button" class="btn sm ghost" data-all>${icon('check-square')}<span>الكل</span></button>
        <button type="button" class="btn sm ghost" data-none>${icon('square')}<span>لا شيء</span></button>
        <button type="button" class="btn sm ghost danger-t" data-drop-off title="حذف غير المحدد">${icon('trash')}<span>حذف غير المحدد</span></button>
      </div>
      ${live.length
        ? `<div class="ocr-words">${items.map((it, i) => (it.removed ? '' : `
          <div class="ow${it.on ? ' on' : ''}" data-i="${i}">
            <label class="ck"><input type="checkbox" ${it.on ? 'checked' : ''} aria-label="${esc(it.word)}"><span class="ck-box">${icon('check')}</span></label>
            <input class="ow-in${lang === 'eng' ? ' en' : ''}" type="text" value="${esc(it.word)}" dir="auto" spellcheck="false" autocapitalize="off" autocomplete="off">
            ${it.exists ? `<span class="flag ok mini" title="موجودة">${icon('check')}</span>` : ''}
            <button type="button" class="ow-x" data-drop aria-label="حذف" title="حذف">${icon('x')}</button>
          </div>`)).join('')}</div>`
        : `<div class="empty">${icon('image', 'empty-ic')}<p>لا كلمات</p></div>`}`;
    syncPick();
  }

  const visibleRows = () => $$('.ow', s.body).filter(r => r.style.display !== 'none');

  function syncPick() {
    const live = items.filter(i => !i.removed);
    const n = live.filter(i => i.on && cleanWord(i.word)).length;
    s.setFoot(`<span class="pick-count en" dir="ltr">${n} / ${live.length}</span>
      <button type="button" class="btn primary grow" data-next ${n ? '' : 'disabled'}><span>التالي</span><b class="cnt">${n || ''}</b>${icon('chev-left')}</button>`);
  }

  function setRows(rows, on) {
    rows.forEach(r => {
      const it = items[+r.dataset.i];
      it.on = on;
      r.classList.toggle('on', on);
      r.querySelector('.ck input').checked = on;
    });
    syncPick();
  }

  /* ---- step 3: meanings + lesson, in batches of 20 ---- */
  function composeStep() {
    step = 'compose';
    queue = items.filter(i => i.on && !i.removed && cleanWord(i.word));
    pos = 0;
    renderBatch(presetLesson && store.getLesson(presetLesson) ? presetLesson : defaultLesson());
  }

  function renderBatch(lessonId) {
    composers.forEach(c => c.destroy());
    composers = [];
    if (pos >= queue.length) { s.close(); return; }
    const end = Math.min(pos + BATCH, queue.length);
    s.setTitle('مراجعة وحفظ');
    s.body.innerHTML = `
      <div class="ocr-all">
        <span class="lbl">الدرس للكل</span>
        <select class="select all-lesson" aria-label="الدرس للكل"></select>
        <button type="button" class="icon-btn" data-new-all aria-label="درس جديد" title="درس جديد">${icon('folder-plus')}</button>
        ${queue.length > BATCH ? `<span class="pill batch en" dir="ltr">${pos + 1}–${end} / ${queue.length}</span>` : ''}
      </div>
      <div class="ocr-cards"></div>`;
    fillAll(lessonId);
    const wrap = $('.ocr-cards', s.body);
    for (const it of queue.slice(pos, end)) {
      const c = new Composer({
        word: cleanWord(it.word),
        lessonId: $('.all-lesson', s.body).value,
        meanings: it.ar || [],
        noLookup: !!it.ar?.length,
        presetGroup: 'ai',
        compact: true,
        onChange: syncCompose,
        onRemove: cc => { cc.destroy(); cc.el.remove(); composers = composers.filter(x => x !== cc); syncCompose(); },
      });
      c.item = it;
      composers.push(c);
      wrap.appendChild(c.el);
    }
    s.foot.innerHTML = '';
    syncCompose();
    s.body.scrollTop = 0;
  }

  function fillAll(val) {
    const sel = $('.all-lesson', s.body);
    if (!sel) return;
    sel.innerHTML = '<option value="">— بدون درس —</option>'
      + store.state.lessons.map(l => `<option value="${esc(l.id)}">${esc(l.name)}</option>`).join('');
    sel.value = store.getLesson(val) ? val : '';
  }

  function syncCompose() {
    if (step !== 'compose') return;
    const n = composers.filter(c => c.isValid()).length;
    const more = pos + BATCH < queue.length;
    if (!s.foot.querySelector('[data-save-all]')) {
      s.setFoot(`<button type="button" class="btn" data-back>${icon('chev-right')}<span>رجوع</span></button>
        ${more ? `<button type="button" class="btn" data-skip><span>الدفعة التالية</span>${icon('chev-left')}</button>` : ''}
        <button type="button" class="btn primary grow" data-save-all>${icon('check')}<span>حفظ</span><b class="cnt"></b></button>`);
    }
    const b = s.foot.querySelector('[data-save-all]');
    b.disabled = !n;
    b.querySelector('.cnt').textContent = n || '';
  }

  async function saveBatch() {
    const ready = composers.filter(c => c.isValid());
    for (const c of ready) {
      try {
        const saved = await store.saveWord(c.getValue());
        if (c.item?.examples?.length && !saved.examples?.length) await store.patchWord(saved.id, { examples: c.item.examples, sentence: c.item.examples[0].en });
        savedTotal++;
        if (c.item) { c.item.on = false; c.item.exists = true; }
        c.destroy();
        c.el.remove();
      } catch (e) { console.error(e); }
    }
    composers = composers.filter(c => c.el.isConnected);
    lsSet('q:lastLesson', $('.all-lesson', s.body)?.value || '');
    if (!composers.length) { pos += BATCH; renderBatch($('.all-lesson', s.body)?.value || ''); return; }
    composers.forEach(c => c.el.classList.toggle('need', !c.isValid()));
    syncCompose();
  }

  /* ---- events ---- */
  s.el.addEventListener('click', async e => {
    const t = e.target;
    let b;
    if (t.closest('[data-start]')) { readRange(); runStep(); }
    else if (t.closest('[data-stop]')) {
      stopAsked = true;
      const sb = t.closest('[data-stop]');
      sb.disabled = true;
      sb.innerHTML = '<span class="spin"></span>';
    }
    else if (t.closest('[data-retry]')) runStep();
    else if ((b = t.closest('[data-lang]'))) {
      if (b.dataset.lang === lang) return;
      lang = b.dataset.lang;
      lsSet('q:ocrLang', lang);
      if (step === 'range') { $$('[data-lang]', s.body).forEach(x => x.classList.toggle('on', x.dataset.lang === lang)); }
      else runStep();
    }
    else if (t.closest('[data-all]')) setRows(visibleRows(), true);
    else if (t.closest('[data-none]')) setRows(visibleRows(), false);
    else if (t.closest('[data-drop-off]')) {
      items.forEach(i => { if (!i.on) i.removed = true; });
      pickStep();
    }
    else if ((b = t.closest('[data-drop]'))) {
      const row = b.closest('.ow');
      items[+row.dataset.i].removed = true;
      row.remove();
      syncPick();
    }
    else if (t.closest('[data-next]')) composeStep();
    else if (t.closest('[data-back]')) { composers.forEach(c => c.destroy()); composers = []; pickStep(); }
    else if (t.closest('[data-skip]')) { pos += BATCH; renderBatch($('.all-lesson', s.body)?.value || ''); }
    else if (t.closest('[data-save-all]')) saveBatch();
    else if (t.closest('[data-new-all]')) {
      const name = await promptText({ title: 'درس جديد', value: store.nextLessonName(), placeholder: 'رقم أو اسم الدرس' });
      if (!name) return;
      const l = await store.addLesson(name);
      if (l) { fillAll(l.id); composers.forEach(c => c.setLesson(l.id)); }
    }
  });
  s.el.addEventListener('change', e => {
    const t = e.target;
    if (step === 'pick' && t.matches('.ow .ck input')) {
      const row = t.closest('.ow');
      items[+row.dataset.i].on = t.checked;
      row.classList.toggle('on', t.checked);
      syncPick();
    } else if (t.matches('.all-lesson')) {
      composers.forEach(c => c.setLesson(t.value));
    }
  });
  s.el.addEventListener('input', e => {
    const t = e.target;
    if (step !== 'pick') return;
    if (t.matches('.ow-in')) {
      items[+t.closest('.ow').dataset.i].word = t.value;
      syncPick();
    } else if (t.matches('[data-filter]')) {
      const q = normAny(t.value);
      $$('.ow', s.body).forEach(r => {
        const w = normAny(items[+r.dataset.i].word);
        r.style.display = !q || w.includes(q) ? '' : 'none';
      });
    }
  });

  begin();
}

boot();
