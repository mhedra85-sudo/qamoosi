import { grammarText, normalizeText } from './quality.js';
import { archive, camera } from './documents.js';
// Grammar: topics with an explanation, attached files (pictures, PDF…), text taken from a file, or written by AI.
// With an AI key: added material is organized and translated, and every rule can get more examples.
import * as store from './store.js';
import * as ai from './ai.js';
import { esc, uid, downloadBlob, cleanWord, fmtDate } from './util.js';
import { icon } from './icons.js';
import { sheet, choose, toast, speakWith } from './ui.js';

const MAX_FILE = 25 * 1024 * 1024;

/** Very small formatter: ## heading, - point, **bold**, blank line = new paragraph. Text is escaped first. */
export function formatBody(text) {
  const lines = esc(normalizeText(text)).split(/\r?\n/);
  let html = '';
  let list = false;
  const inline = s => s.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
  for (const raw of lines) {
    const l = raw.trim();
    if (/^[-•*]\s+/.test(l)) {
      if (!list) { html += '<ul>'; list = true; }
      html += `<li dir="auto">${inline(l.replace(/^[-•*]\s+/, ''))}</li>`;
      continue;
    }
    if (list) { html += '</ul>'; list = false; }
    if (!l) continue;
    if (/^#{1,3}\s+/.test(l)) html += `<h4 dir="auto">${inline(l.replace(/^#{1,3}\s+/, ''))}</h4>`;
    else html += `<p dir="auto">${inline(l)}</p>`;
  }
  if (list) html += '</ul>';
  return html;
}

const snippet = t => cleanWord(String(t || '').replace(/[#*\-•]/g, ' ')).slice(0, 140);
/** Ask the app to open the AI company picker (the assistant lives in app.js). */
const needAi = () => window.dispatchEvent(new CustomEvent('q:need-ai'));
/** English sentences already in a topic (body lines + extra examples), so new ones are different. */
const englishLines = t => [
  ...String(t.body || '').split(/\r?\n/).map(l => l.replace(/^[-•*\d.)\s]+/, '').trim()).filter(l => /^[A-Za-z][^ء-ي]*[a-z]/.test(l) && l.split(' ').length > 2),
  ...(t.extra || []).map(x => x.en),
];
const extraHtml = list => (list?.length ? `
  <h4 class="g-extra-t">أمثلة إضافية <span class="pill en">${list.length}</span></h4>
  <div class="ex-list">${list.map((x, i) => `
    <div class="ex">
      <p class="ex-en en" dir="ltr">${esc(x.en)}</p>
      ${x.ar ? `<p class="ex-ar">${esc(x.ar)}</p>` : ''}
      <div class="ex-act">
        <button type="button" class="say-sm" data-say-x="${i}" data-acc="us">${icon('volume')}<span class="en">US</span></button>
        <button type="button" class="say-sm" data-say-x="${i}" data-acc="uk">${icon('volume')}<span class="en">UK</span></button>
      </div>
    </div>`).join('')}</div>` : '');

export function render(main) {
  const topics = store.state.grammar;
  main.innerHTML = `
    <div class="gram">
      <div class="gram-head">
        <h2>Grammar</h2><span class="pill">${topics.length}</span>
        <span class="spacer"></span>
        <button type="button" class="btn sm" data-g-new>${icon('plus')}<span>موضوع جديد</span></button>
      </div>
      ${topics.length ? `<div class="gram-list">${topics.map(t => `
        <button type="button" class="g-card" data-g-open="${esc(t.id)}">
          <b class="g-title" dir="auto">${esc(t.title)}</b>
          ${t.body ? `<span class="g-snip" dir="auto">${esc(snippet(t.body))}</span>` : ''}
          <span class="g-meta">
            ${t.lessonId && store.lessonName(t.lessonId) ? `<span class="tag">${esc(store.lessonName(t.lessonId))}</span>` : ''}
            ${(t.files || []).length ? `<span class="g-files">${icon('paperclip')}<b class="en">${t.files.length}</b></span>` : ''}
          </span>
        </button>`).join('')}</div>`
      : `<div class="empty">${icon('scroll', 'empty-ic')}<div class="empty-btns">
          <button type="button" class="btn primary" data-g-new>${icon('plus')}<span>موضوع جديد</span></button></div></div>`}
    </div>`;
  const root = main.querySelector('.gram');
  root.addEventListener('click', e => {
    let b;
    if (e.target.closest('[data-g-new]')) openEditor();
    else if ((b = e.target.closest('[data-g-open]'))) openTopic(b.dataset.gOpen);
  });
}

/* ---------------- view ---------------- */
export function openTopic(id) {
  const t = store.getTopic(id);
  if (!t) return;
  const urls = [];
  const s = sheet({
    title: t.title,
    cls: 'gram-sheet wide',
    headExtra: `<button type="button" class="icon-btn" data-edit aria-label="تعديل" title="تعديل">${icon('edit')}</button>
      <button type="button" class="icon-btn danger" data-del aria-label="حذف" title="حذف">${icon('trash')}</button>`,
    onClose: () => urls.forEach(u => URL.revokeObjectURL(u)),
  });
  const ln = t.lessonId ? store.lessonName(t.lessonId) : '';
  s.body.innerHTML = `
    ${ln ? `<span class="tag">${esc(ln)}</span>` : ''}
    <article class="g-body">${formatBody(t.body) || ''}</article>
    <section class="g-more">
      <div class="g-extra">${extraHtml(t.extra)}</div>
      <button type="button" class="btn soft block" data-more-ex>${icon('sparkle')}<span>أمثلة زيادة</span></button>
    </section>
    ${(t.files || []).length ? `<h3 class="sec-t">الملفات</h3><div class="g-att">${t.files.map(f => `
      <div class="g-file" data-fid="${esc(f.id)}">
        ${/^image\//.test(f.type) ? '<img alt="">' : `<span class="g-fic">${icon('file')}</span>`}
        <span class="g-fname" dir="auto">${esc(f.name)}</span>
        <button type="button" class="icon-btn" data-save-file="${esc(f.id)}" aria-label="حفظ" title="حفظ">${icon('download')}</button>
      </div>`).join('')}</div>` : ''}
    <p class="g-date">${fmtDate(t.updatedAt || t.createdAt)}</p>`;
  // show attached pictures
  for (const f of t.files || []) {
    if (!/^image\//.test(f.type)) continue;
    store.getMedia(f.id).then(m => {
      if (!m?.blob || !s.el.open) return;
      const u = URL.createObjectURL(m.blob);
      urls.push(u);
      const img = s.body.querySelector(`[data-fid="${CSS.escape(f.id)}"] img`);
      if (img) img.src = u;
    });
  }
  // tap an English line to hear it
  s.body.querySelector('.g-body').addEventListener('click', e => {
    const el = e.target.closest('p, li');
    if (el && /^[A-Za-z]/.test(el.textContent.trim())) speakWith(el, el.textContent.trim(), 'us');
  });
  s.el.addEventListener('click', async e => {
    let b;
    if ((b = e.target.closest('[data-say-x]'))) {
      const x = (store.getTopic(id)?.extra || [])[+b.dataset.sayX];
      if (x) speakWith(b, x.en, b.dataset.acc);
    } else if ((b = e.target.closest('[data-more-ex]'))) {
      if (!ai.hasKey()) { needAi(); return; }
      const cur = store.getTopic(id);
      if (!cur || b.disabled) return;
      b.disabled = true;
      const label = b.innerHTML;
      b.innerHTML = '<span class="spin"></span>';
      try {
        const r = await ai.grammarExamples(cur.title, cur.body, englishLines(cur));
        if (r.examples.length) {
          const saved = await store.patchTopic(id, { extra: [...(cur.extra || []), ...r.examples].slice(-60) });
          const box = s.body.querySelector('.g-extra');
          if (box && saved) { box.innerHTML = extraHtml(saved.extra); box.lastElementChild?.lastElementChild?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
        }
      } catch (err) { toast(err.message || 'تعذر الطلب', 'err'); if (err.kind === 'key') needAi(); }
      if (b.isConnected) { b.disabled = false; b.innerHTML = label; }
    } else if (e.target.closest('[data-edit]')) { s.close(); openEditor(id); }
    else if (e.target.closest('[data-del]')) {
      const r = await choose({ title: `حذف «${t.title}»؟`, buttons: [{ label: 'حذف', value: 'del', icon: 'trash', cls: 'danger' }, { label: 'إلغاء', value: null, cls: 'ghost' }] });
      if (r === 'del') { await store.deleteTopic(id); s.close(); toast('تم الحذف'); }
    } else if ((b = e.target.closest('[data-save-file]'))) {
      const f = t.files.find(x => x.id === b.dataset.saveFile);
      const m = await store.getMedia(f.id);
      if (m?.blob) downloadBlob(m.blob, f.name);
    }
  });
}

/* ---------------- add / edit ---------------- */
async function textFromFile(file, onProgress) {
  if (/^text\//.test(file.type) || /\.(txt|md)$/i.test(file.name)) return file.text();
  const ocr = await import('./ocr.js');
  if (ocr.isPdf(file)) {
    const doc = await ocr.openPdf(file);
    let out = '';
    let engine = null;
    try {
      for (let p = 1; p <= doc.numPages; p++) {
        onProgress?.(p / doc.numPages);
        let text = await ocr.pdfPageText(doc, p);
        if (!text) {
          engine ||= await ocr.createOcr('eng+ara');
          text = grammarText(await engine.read(await ocr.pdfPageImage(doc, p)));
        } else text = grammarText({ text });
        out += text.replace(/[ \t]+/g, ' ').trim() + '\n\n';
      }
    } finally { engine?.stop(); doc.destroy?.(); }
    return out.trim();
  }
  if (/^image\//.test(file.type)) {
    const data = await ocr.recognize(await ocr.prepareImage(file), 'eng+ara', onProgress);
    return grammarText(data);
  }
  throw new Error('unsupported');
}

export function openEditor(id = null, original = null) {
  const t = id ? store.getTopic(id) : null;
  let files = (t?.files || []).map(f => ({ ...f }));
  const added = [];        // new files: { id, blob, name, type } saved on "حفظ"
  const removed = [];
  const s = sheet({ title: t ? 'تعديل الموضوع' : 'موضوع جديد', cls: 'gram-sheet wide' });
  s.body.innerHTML = `
    <div class="g-form">
      <input class="input g-title-in" type="text" dir="auto" placeholder="العنوان · Present Simple" value="${esc(t?.title || '')}">
      <div class="g-row">
        <span class="lbl">الدرس</span>
        <select class="select g-lesson"><option value="">— بدون درس —</option>${store.state.lessons.map(l => `<option value="${esc(l.id)}" ${t?.lessonId === l.id ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}</select>
      </div>
      <div class="g-tools">
        <button type="button" class="btn sm soft" data-ai-go>${icon('sparkle')}<span class="ai-go-l"></span></button>
        <button type="button" class="btn sm ghost" data-ai-undo hidden>${icon('undo')}<span>تراجع</span></button>
        <button type="button" class="btn sm" data-camera>${icon('camera')} تصوير</button>
        <button type="button" class="btn sm" data-from-file>${icon('upload')}<span>نص من ملف</span></button>
        <button type="button" class="btn sm" data-attach>${icon('paperclip')}<span>إرفاق ملف</span></button>
        <span class="g-busy" hidden><span class="spin"></span><b class="en"></b></span>
      </div>
      <textarea class="input g-body-in" dir="auto" rows="14" placeholder="## القاعدة&#10;- ...&#10;**مهم**">${esc(t?.body || '')}</textarea>
      <div class="g-att edit"></div>
      <input type="file" class="g-file-attach" multiple hidden>
      <input type="file" class="g-file-text" accept=".pdf,application/pdf,image/*,.txt,text/plain" hidden>
    </div>`;
  s.setFoot(`<button type="button" class="btn primary grow" data-save>${icon('check')}<span>حفظ</span></button>`);
  const $b = sel => s.body.querySelector(sel);
  const busy = (on, pct = '') => { s.foot.querySelector('[data-save]').disabled = on; $b('.g-busy').hidden = !on; $b('.g-busy b').textContent = pct; s.body.querySelectorAll('.g-tools .btn').forEach(x => { x.disabled = on; }); };
  const drawFiles = () => {
    $b('.g-att').innerHTML = files.map(f => `
      <div class="g-file"><span class="g-fic">${icon(/^image\//.test(f.type) ? 'image' : 'file')}</span>
        <span class="g-fname" dir="auto">${esc(f.name)}</span>
        <button type="button" class="icon-btn" data-rm="${esc(f.id)}" aria-label="إزالة" title="إزالة">${icon('x')}</button></div>`).join('');
  };
  drawFiles();
  const appendText = txt => {
    const ta = $b('.g-body-in');
    ta.value = (ta.value.trim() ? ta.value.trim() + '\n\n' : '') + txt;
    aiLabel();
  };
  // one smart button: an empty page gets an explanation of the title; added material gets organized + translated
  const aiLabel = () => { $b('.ai-go-l').textContent = $b('.g-body-in').value.trim() ? 'ترتيب وترجمة' : 'اكتب الشرح'; };
  aiLabel();
  let before = null;   // the text as it was before the AI rewrote it («تراجع»)
  const runAi = async () => {
    if (!ai.hasKey()) { needAi(); return; }
    const title = cleanWord($b('.g-title-in').value);
    const body = $b('.g-body-in').value.trim();
    if (!body && !title) { $b('.g-title-in').focus(); return; }
    busy(true);
    try {
      const text = body ? await ai.grammarOrganize(title, body) : await ai.grammarExplain(title);
      if (s.el.open && text.trim()) {
        before = $b('.g-body-in').value;
        $b('.g-body-in').value = normalizeText(text).trim();
        $b('[data-ai-undo]').hidden = false;
        aiLabel();
      }
    } catch (err) { toast(err.message || 'تعذر الطلب', 'err'); if (err.kind === 'key') needAi(); }
    busy(false);
  };
  $b('.g-body-in').addEventListener('input', aiLabel);

  s.el.addEventListener('click', async e => {
    let b;
    if (e.target.closest('[data-camera]')) camera(f => readFile(f));
    else if (e.target.closest('[data-attach]')) $b('.g-file-attach').click();
    else if (e.target.closest('[data-from-file]')) $b('.g-file-text').click();
    else if ((b = e.target.closest('[data-rm]'))) {
      const fid = b.dataset.rm;
      files = files.filter(f => f.id !== fid);
      const i = added.findIndex(a => a.id === fid);
      if (i >= 0) added.splice(i, 1); else removed.push(fid);
      drawFiles();
    } else if (e.target.closest('[data-ai-go]')) runAi();
    else if (e.target.closest('[data-ai-undo]')) {
      if (before !== null) { $b('.g-body-in').value = before; before = null; }
      $b('[data-ai-undo]').hidden = true;
      aiLabel();
    } else if (e.target.closest('[data-save]')) {
      const title = cleanWord($b('.g-title-in').value);
      if (!title) { $b('.g-title-in').focus(); return; }
      try {
        for (const a of added) await store.putMedia(a.id, a.blob, { name: a.name, type: a.type });
        if (removed.length) await store.removeMedia(removed);
        const saved = await store.saveTopic({ id, title, body: $b('.g-body-in').value, lessonId: $b('.g-lesson').value, files });
        s.close();
        toast('تم الحفظ', 'ok');
        openTopic(saved.id);
      } catch (err) { console.error(err); toast('تعذر الحفظ', 'err'); }
    }
  });
  $b('.g-file-attach').addEventListener('change', e => {
    for (const f of e.target.files || []) {
      if (f.size > MAX_FILE) { toast('الملف كبير جداً', 'err'); continue; }
      archive([f], 'Grammar');
      const rec = { id: uid('f'), blob: f, name: f.name, type: f.type || 'application/octet-stream' };
      added.push(rec);
      files.push({ id: rec.id, name: rec.name, type: rec.type });
    }
    e.target.value = '';
    drawFiles();
  });
  $b('.g-file-text').addEventListener('change', async e => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (f) readFile(f);
  });
  async function readFile(f, archived = false) {
    if (!archived) archive([f], 'Grammar');
    busy(true);
    try {
      const text = await textFromFile(f, p => busy(true, Math.round(p * 100) + '%'));
      busy(false);
      if (!s.el.open) return;
      if (!text) { toast('لم أجد نصًا واضحًا', 'err'); return; }
      appendText(text);
    } catch (err) { console.error(err); toast('تعذرت القراءة', 'err'); busy(false); }
  }
  if (original) readFile(original, true);
  if (!t) $b('.g-title-in').focus();
}
