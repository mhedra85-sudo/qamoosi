// Quizzes on the user's words: choose which words, how many questions and the question type.
import * as store from './store.js';
import { esc, lsGet, lsSet } from './util.js';
import { icon } from './icons.js';
import { sheet, toast, pronounce, stopAll } from './ui.js';
const myName = () => lsGet('q:me', '');
import { ready, makeQuestions } from './questions.js';

const TYPES = [
  { id: 'en2ar', label: 'إنجليزي ← عربي' },
  { id: 'ar2en', label: 'عربي ← إنجليزي' },
  { id: 'listen', label: 'استماع' },
  { id: 'mix', label: 'مختلط' },
];
const COUNTS = [5, 10, 20, 30];

const meaning = w => w.ar.slice(0, 2).join('، ');
const weak = w => (w.stats?.w || 0) > (w.stats?.c || 0) || ((w.stats?.w || 0) > 0 && (w.stats?.c || 0) < 2);

const THIS_DEVICE = 'هذا الجهاز';
const typeLabel = id => TYPES.find(t => t.id === id)?.label || '';
const pct = q => Math.round((q.score / q.total) * 100);
const timeFmt = new Intl.DateTimeFormat('ar-EG-u-nu-latn', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

// results used to live in localStorage on each device: move them into the shared store once
let migrated = false;
async function migrateOldHistory() {
  if (migrated) return;
  migrated = true;
  let old = [];
  try { old = JSON.parse(lsGet('q:quizHistory', '[]')); } catch { /* ignore */ }
  if (!Array.isArray(old) || !old.length) return;
  for (const h of old.reverse()) await store.addQuiz({ score: h.score, total: h.total, at: h.at, by: myName(), type: '', wrong: [] });
  try { localStorage.removeItem('q:quizHistory'); } catch { /* ignore */ }
}

/** Per person: number of quizzes, average, best, last time, and the trend of the last 3. */
function followUp(results) {
  const people = new Map();
  for (const q of results) {
    const who = q.by || THIS_DEVICE;
    if (!people.has(who)) people.set(who, []);
    people.get(who).push(q);
  }
  return [...people.entries()].map(([who, list]) => {
    const avg = Math.round(list.reduce((n, q) => n + pct(q), 0) / list.length);
    const recent = list.slice(0, 3);
    const recentAvg = Math.round(recent.reduce((n, q) => n + pct(q), 0) / recent.length);
    return { who, n: list.length, avg, best: Math.max(...list.map(pct)), last: list[0].at, trend: list.length > 3 ? recentAvg - avg : 0 };
  });
}

function resultsHtml() {
  const results = store.state.quizzes;
  if (!results.length) return '';
  const people = followUp(results);
  return `
    <section class="q-card q-follow">
      <h3 class="sec-t">المتابعة</h3>
      <div class="q-people">${people.map(p => `
        <div class="q-person">
          <div class="q-who" dir="auto">${esc(p.who)}</div>
          <div class="q-avg en">${p.avg}%</div>
          <div class="q-pstats">
            <span>${icon('quiz')}<b class="en">${p.n}</b></span>
            <span>${icon('trophy')}<b class="en">${p.best}%</b></span>
            ${p.trend ? `<span class="${p.trend > 0 ? 'up' : 'down'}"><b class="en" dir="ltr">${p.trend > 0 ? '+' : ''}${p.trend}%</b></span>` : ''}
          </div>
          <div class="q-when">${timeFmt.format(new Date(p.last))}</div>
        </div>`).join('')}</div>
      <h3 class="sec-t">آخر النتائج</h3>
      <div class="q-hist">${results.slice(0, 30).map(q => `
        <details class="q-res">
          <summary>
            <b class="en q-sc" dir="ltr">${q.score}/${q.total}</b>
            <span class="bar-mini"><i style="width:${pct(q)}%"></i></span>
            <span class="q-meta"><span dir="auto">${esc(q.by || THIS_DEVICE)}</span> · ${timeFmt.format(new Date(q.at))}</span>
          </summary>
          <div class="q-res-body">
            ${q.title || q.type ? `<div class="q-res-sub">${esc([q.title, typeLabel(q.type)].filter(Boolean).join(' · '))}</div>` : ''}
            ${(q.wrong || []).length ? `<div class="q-wrong">${q.wrong.map(w => `<div class="q-w"><b class="en" dir="ltr">${esc(w.en)}</b><span>${esc(w.ar)}</span></div>`).join('')}</div>`
              : `<div class="q-res-sub ok">${icon('check')} ${q.score === q.total ? '100%' : ''}</div>`}
          </div>
        </details>`).join('')}</div>
    </section>`;
}

/** The quiz tab. ctx: { lessons: [{ id, name, n }], selected: [ids], wordsOfLesson(id) } */
export function renderHome(main, ctx) {
  const all = store.state.words.filter(ready);
  ctx = { ...ctx, selected: ctx.selected.filter(id => ready(store.getWord(id))),
    lessons: ctx.lessons.map(l => ({ ...l, n: ctx.wordsOfLesson(l.id).filter(ready).length })).filter(l => l.n) };
  const prefs = (() => { try { return JSON.parse(lsGet('q:quizPrefs', '{}')); } catch { return {}; } })();
  const weakWords = all.filter(weak);
  const scopes = [
    { id: 'all', label: 'كل الكلمات', n: all.length },
    { id: 'lesson', label: 'درس', n: null },
    ...(ctx.selected.length ? [{ id: 'selected', label: 'المحدد', n: ctx.selected.length }] : []),
    ...(weakWords.length ? [{ id: 'weak', label: 'الكلمات الصعبة', n: weakWords.length }] : []),
  ];
  let scope = scopes.some(s => s.id === prefs.scope) && (prefs.scope !== 'lesson' || ctx.lessons.length) ? prefs.scope : 'all';
  let type = TYPES.some(t => t.id === prefs.type) ? prefs.type : 'en2ar';
  let count = Math.max(1, Math.min(200, Math.floor(Number(prefs.count)) || 10));
  let lessonId = ctx.lessons.some(l => l.id === prefs.lessonId) ? prefs.lessonId : ctx.lessons[0]?.id || '';

  const pool = () => {
    if (scope === 'lesson') return ctx.wordsOfLesson(lessonId).filter(ready);
    if (scope === 'selected') return ctx.selected.map(id => store.getWord(id)).filter(Boolean);
    if (scope === 'weak') return all.filter(weak);
    return all;
  };

  migrateOldHistory().catch(() => toast('تعذر استرجاع النتائج القديمة', 'err'));
  if (all.length < 2) {
    main.innerHTML = `<div class="empty">${icon('quiz', 'empty-ic')}<p>أضف كلمتين بمعانيهما على الأقل</p></div>` + resultsHtml();
    return;
  }

  main.innerHTML = `
    <div class="quiz-home">
      <section class="q-card">
        <h3 class="sec-t">الكلمات</h3>
        <div class="opts q-scope">${scopes.map(s => `
          <label class="opt"><input type="radio" name="qs" value="${s.id}" ${s.id === scope ? 'checked' : ''}><span class="opt-in">
            <b>${s.label}</b>${s.id === 'lesson'
              ? `<select class="select" data-lesson aria-label="الدرس" ${ctx.lessons.length ? '' : 'disabled'}>${ctx.lessons.map(l => `<option value="${esc(l.id)}" ${l.id === lessonId ? 'selected' : ''}>${esc(l.name)} (${l.n})</option>`).join('')}</select>`
              : `<em class="en">${s.n}</em>`}</span></label>`).join('')}
        </div>
        <h3 class="sec-t">عدد الأسئلة</h3>
        <div class="q-count">
          ${COUNTS.map(n => `<button type="button" class="chip en${n === count ? ' on' : ''}" data-n="${n}">${n}</button>`).join('')}
          <input class="input en q-num" type="number" inputmode="numeric" min="1" max="200" value="${count}" aria-label="عدد الأسئلة">
        </div>
        <h3 class="sec-t">نوع الأسئلة</h3>
        <div class="seg q-type">${TYPES.map(t => `<button type="button" class="${t.id === type ? 'on' : ''}" data-t="${t.id}">${t.label}</button>`).join('')}</div>
        <button type="button" class="btn primary block q-start">${icon('quiz')}<span>ابدأ الاختبار</span><b class="cnt en"></b></button>
      </section>
      ${resultsHtml()}
    </div>`;

  const root = main.querySelector('.quiz-home');
  const sync = () => {
    const p = pool();
    const n = Math.max(1, Math.min(count, 200));
    const startBtn = root.querySelector('.q-start');
    startBtn.disabled = p.length < 2;
    startBtn.querySelector('.cnt').textContent = p.length >= 2 ? Math.min(n, p.length) : '';
    root.querySelectorAll('[data-n]').forEach(b => b.classList.toggle('on', +b.dataset.n === count));
    root.querySelectorAll('[data-t]').forEach(b => b.classList.toggle('on', b.dataset.t === type));
    lsSet('q:quizPrefs', JSON.stringify({ scope, type, count, lessonId }));
  };
  root.addEventListener('change', e => {
    const t = e.target;
    if (t.name === 'qs') scope = t.value;
    else if (t.matches('[data-lesson]')) { lessonId = t.value; scope = 'lesson'; root.querySelector('input[value="lesson"]').checked = true; }
    else if (t.matches('.q-num')) count = Math.max(1, Math.min(200, parseInt(t.value, 10) || 10));
    sync();
  });
  root.addEventListener('input', e => { if (e.target.matches('.q-num')) { count = Math.max(1, Math.min(200, parseInt(e.target.value, 10) || 1)); sync(); } });
  root.addEventListener('click', e => {
    let b;
    if ((b = e.target.closest('[data-n]'))) { count = +b.dataset.n; root.querySelector('.q-num').value = count; sync(); }
    else if ((b = e.target.closest('[data-t]'))) { type = b.dataset.t; sync(); }
    else if (e.target.closest('.q-start')) run(pool(), count, type, scope === 'lesson' ? ctx.lessons.find(l => l.id === lessonId)?.name : 'اختبار');
  });
  sync();
}

/** Runs a quiz in a full sheet. */
export function run(pool, count, type, title = 'اختبار', candidates = pool) {
  pool = pool.filter(ready);
  if (!pool.length || candidates.filter(ready).length < 2) { toast('أضف كلمتين بمعانيهما على الأقل'); return; }
  const qs = makeQuestions(pool, count, type, candidates);
  if (!qs.length) { toast('اختر كلمات أكثر بمعانٍ مختلفة'); return; }
  let finished = false;
  let timer;
  let recorded = false;
  let i = 0;
  let score = 0;
  let locked = false;
  const wrong = [];
  const s = sheet({ title, cls: 'quiz-sheet', onClose: () => { clearTimeout(timer); stopAll(); } });

  const draw = () => {
    const q = qs[i];
    s.body.scrollTop = 0;
    locked = false;
    s.setTitle(title);
    const prompt = q.t === 'en2ar'
      ? `<div class="q-word en" dir="ltr">${esc(q.w.en)}</div>
         <div class="q-say"><button type="button" class="say-sm" data-say="us">${icon('volume')}<span class="en">US</span></button><button type="button" class="say-sm" data-say="uk">${icon('volume')}<span class="en">UK</span></button></div>`
      : q.t === 'ar2en'
        ? `<div class="q-word ar">${esc(meaning(q.w))}</div>`
        : `<button type="button" class="q-listen" data-say="us" aria-label="استمع">${icon('volume')}</button>
           <div class="q-say"><button type="button" class="say-sm" data-say="uk">${icon('volume')}<span class="en">UK</span></button></div>`;
    const label = o => (q.t === 'en2ar' ? esc(meaning(o)) : `<span class="en" dir="ltr">${esc(o.en)}</span>`);
    s.body.innerHTML = `
      <div class="q-top"><span class="en" dir="ltr">${i + 1} / ${qs.length}</span><span class="spacer"></span><span class="q-score">${icon('check')}<b class="en">${score}</b></span></div>
      <div class="progress"><div class="bar" style="width:${Math.round((i / qs.length) * 100)}%"></div></div>
      <div class="q-prompt">${prompt}</div>
      <div class="q-opts">${q.opts.map((o, k) => `<button type="button" class="q-opt" data-k="${k}">${label(o)}</button>`).join('')}</div>`;
    s.setFoot(`<button type="button" class="btn primary grow" data-next hidden>${icon('chev-left')}<span>${i + 1 < qs.length ? 'التالي' : 'النتيجة'}</span></button>`);
    if (q.t === 'listen') timer = setTimeout(() => {
      if (s.el.open && !locked && qs[i] === q) pronounce(s.body.querySelector('.q-listen'), q.w, 'us');
    }, 150);
  };

  const answer = k => {
    if (finished || locked || !Number.isInteger(k) || !qs[i]?.opts[k]) return;
    clearTimeout(timer);
    stopAll();
    locked = true;
    const q = qs[i];
    const ok = k === q.answer;
    const btns = s.body.querySelectorAll('.q-opt');
    btns.forEach((b, j) => { b.disabled = true; if (j === q.answer) b.classList.add('right'); else if (j === k) b.classList.add('wrong'); });
    const st = { c: (q.w.stats?.c || 0) + (ok ? 1 : 0), w: (q.w.stats?.w || 0) + (ok ? 0 : 1) };
    store.patchWord(q.w.id, { stats: st });
    if (ok) score++; else wrong.push(q.w);
    s.body.querySelector('.q-score b').textContent = score;
    const next = s.foot.querySelector('[data-next]');
    next.hidden = false;
    s.body.querySelector('.bar').style.width = Math.round((i+1)*100/qs.length)+'%';
    if (i+1 === qs.length) record();
    if (ok) timer = setTimeout(() => { if (s.el.open && qs[i] === q) go(); }, 900);
  };

  const go = () => { if (!locked || finished) return; clearTimeout(timer); stopAll(); i++; if (i < qs.length) draw(); else finish(); };

  const record = () => {
    if (recorded) return;
    recorded = true;
    store.addQuiz({
      score, total: qs.length, type, title: title === 'اختبار' ? '' : title, by: myName(),
      wrong: wrong.map(w => ({ en: w.en, ar: meaning(w) })),
    }).catch(() => toast('تعذر حفظ نتيجة الاختبار على الجهاز', 'err'));
  };

  const finish = () => {
    finished = true;
    s.body.scrollTop = 0;
    const pct = Math.round((score / qs.length) * 100);
    const uniqueWrong = wrong;
    s.body.innerHTML = `
      <div class="q-done">
        <div class="q-trophy${pct >= 80 ? ' gold' : ''}">${icon('trophy')}</div>
        <div class="q-pct en">${pct}%</div>
        <div class="q-sum" dir="ltr"><b class="en">${score}</b> / <span class="en">${qs.length}</span></div>
        ${uniqueWrong.length ? `<h3 class="sec-t">الأخطاء</h3><div class="q-wrong">${uniqueWrong.map(w => `
          <div class="q-w"><b class="en" dir="ltr">${esc(w.en)}</b><span>${esc(meaning(w))}</span></div>`).join('')}</div>` : ''}
      </div>`;
    s.setFoot(`${uniqueWrong.length ? `<button type="button" class="btn" data-again-wrong>${icon('refresh')}<span>إعادة الأخطاء</span></button>` : ''}
      <button type="button" class="btn primary grow" data-again>${icon('quiz')}<span>اختبار جديد</span></button>`);
    s.foot.querySelector('[data-again-wrong]')?.addEventListener('click', () => { s.close(); run(uniqueWrong, uniqueWrong.length, type, title, candidates); });
    s.foot.querySelector('[data-again]').addEventListener('click', () => { s.close(); run(candidates, count, type, title); });
  };

  s.el.addEventListener('click', e => {
    let b;
    if ((b = e.target.closest('.q-opt'))) answer(+b.dataset.k);
    else if ((b = e.target.closest('[data-say]'))) { clearTimeout(timer); pronounce(b, qs[i].w, b.dataset.say); }
    else if (e.target.closest('[data-next]')) go();
  });
  s.el.addEventListener('keydown', e => {
    if (e.repeat && e.key === 'Enter') e.preventDefault();
    if (finished || e.repeat) return;
    if (/^[1-4]$/.test(e.key) && !locked) answer(+e.key - 1);
    else if (e.key === 'Enter' && locked && !e.target.closest('[data-say]')) { e.preventDefault(); go(); }
  });
  draw();
}
