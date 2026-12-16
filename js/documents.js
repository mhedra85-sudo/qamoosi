import { esc, uid, fmtDate, downloadBlob } from './util.js';
import { sheet, choose, toast } from './ui.js';
import { icon } from './icons.js';

// Keep originals independent of shared vocabulary, attachments and group changes.
let connection;
function database() {
  return connection ||= new Promise((resolve, reject) => {
    const req = indexedDB.open('qamoosi-documents', 1);
    req.onupgradeneeded = () => {
      for (const name of ['meta', 'files']) req.result.createObjectStore(name);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }).catch(e => { connection = null; throw e; });
}

async function transaction(mode, operation) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['meta', 'files'], mode);
    tx.onabort = () => reject(tx.error);
    try {
      const result = operation(tx.objectStore('meta'), tx.objectStore('files'));
      tx.oncomplete = () => resolve(result?.result);
    } catch (e) { tx.abort(); reject(e); }
  });
}

export async function archive(files, section) {
  for (const file of files) {
    if (!/^image\//.test(file.type) && file.type !== 'application/pdf' && !/\.(pdf|png|jpe?g|webp|heic|gif|bmp|avif)$/i.test(file.name)) continue;
    const id = uid('doc');
    const info = { id, name: file.name, size: file.size, time: Date.now(), section };
    try {
      await transaction('readwrite', (meta, blobs) => {
        meta.put(info, id);
        blobs.put(file, id);
      });
      window.dispatchEvent(new Event('q:documents'));
    } catch { toast('تعذر حفظ نسخة في مستندات. تحقق من مساحة الجهاز.', 'err'); }
  }
}

export async function render(main, words, grammar) {
  main.innerHTML = '<section class="docs"><h2>مستندات</h2><p>الملفات محفوظة على هذا الجهاز فقط. حذف الملف هنا يترك الكلمات والموضوعات كما هي.</p><div class="doc-list"></div></section>';
  const list = main.querySelector('.doc-list');
  let records;
  try { records = await transaction('readonly', m => m.getAll()); }
  catch { list.textContent = 'تعذر فتح المستندات على الجهاز.'; return; }
  if (!records.length) { list.textContent = 'ستظهر هنا الصور وملفات PDF عند استيرادها.'; return; }
  for (const item of records.sort((a,b) => b.time - a.time)) {
    const card = document.createElement('article');
    card.innerHTML = `<div>${icon('file')} <b dir="auto">${esc(item.name)}</b></div>
      <small>${esc(item.section)} · ${fmtDate(item.time)} · <bdi>${Math.ceil(item.size / 1024)} KB</bdi></small>
      <div class="doc-actions">
        <button class="btn sm soft" data-doc="words">استخراج كلمات</button>
        <button class="btn sm" data-doc="grammar">Grammar</button>
        <button class="btn sm" data-doc="download">${icon('download')} تنزيل</button>
        <button class="btn sm" data-doc="delete">${icon('trash')} حذف</button>
      </div>`;
    card.onclick = async e => {
      const action = e.target.closest('[data-doc]')?.dataset.doc;
      if (!action) return;
      try {
        if (action === 'delete') {
          if (!await choose({ title: 'حذف النسخة من مستندات؟', info: item.name, buttons: [
            { label: 'حذف', value: true, icon: 'trash' }, { label: 'إلغاء' }] })) return;
          await transaction('readwrite', (m,b) => { m.delete(item.id); b.delete(item.id); });
          if (card.isConnected) render(main, words, grammar);
          return;
        }
        const file = await transaction('readonly', (m,b) => b.get(item.id));
        if (!file) throw new Error();
        if (action === 'words') words(file);
        if (action === 'grammar') grammar(file);
        if (action === 'download') downloadBlob(file, item.name);
      } catch { toast('تعذر الوصول إلى الملف', 'err'); }
    };
    list.append(card);
  }
}

export function camera(receive) {
  let stream, generation = 0;
  let facing = 'environment';
  const stop = () => {
    generation++;
    stream?.getTracks().forEach(t => t.stop());
    stream = null;
  };
  const s = sheet({ title: 'تصوير', cls: 'cam-sheet', onClose: stop });
  s.el.addEventListener('cancel', stop);
  s.el.addEventListener('click', e => { if (e.target.closest('[data-close]')) stop(); });
  s.body.innerHTML = `<div class="cam"><video playsinline autoplay muted></video><div class="cam-err">جارٍ فتح الكاميرا…</div></div>
    <div class="doc-actions"><button class="btn sm" data-native>كاميرا الجهاز</button>
    <button class="btn sm" data-gallery>اختيار صورة</button></div>
    <input type="file" accept="image/*" capture="environment" hidden>
    <input type="file" accept="image/*" hidden>`;
  s.setFoot(`<button class="icon-btn lg" data-flip aria-label="تبديل الكاميرا">${icon('flip')}</button>
    <button class="shutter" disabled data-shot aria-label="تصوير"></button>
    <button class="icon-btn lg" data-retry aria-label="إعادة المحاولة">${icon('refresh')}</button>`);
  const video = s.body.querySelector('video');
  const status = s.body.querySelector('.cam-err');
  const shot = s.foot.querySelector('[data-shot]');
  const idle = message => {
    stop();
    video.srcObject = null;
    shot.disabled = true;
    status.hidden = false;
    status.textContent = message;
  };
  async function start() {
    idle('جارٍ فتح الكاميرا…');
    const id = generation;
    if (!navigator.mediaDevices?.getUserMedia) {
      status.textContent = 'استخدم كاميرا الجهاز أو اختر صورة.';
      return;
    }
    try {
      let pending;
      try {
        pending = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: facing }, width: { ideal: 1920 }, height: { ideal: 1080 } } });
      } catch (e) {
        if (id !== generation || !s.el.open || ['NotAllowedError','SecurityError'].includes(e.name)) throw e;
        pending = await navigator.mediaDevices.getUserMedia({ video: true });
      }
      if (id !== generation || !s.el.open) { pending.getTracks().forEach(t => t.stop()); return; }
      stream = pending;
      video.muted = true;
      video.srcObject = pending;
      await video.play();
      if (id !== generation) return;
      status.hidden = true;
      shot.disabled = false;
      pending.getVideoTracks()[0].onended = () => { if (id === generation) idle('توقفت الكاميرا. أعد المحاولة.'); };
    } catch (e) {
      if (id === generation) idle(e.name === 'NotAllowedError' ? 'اسمح بالوصول للكاميرا من الإعدادات أو استخدم كاميرا الجهاز.' : 'تعذر فتح الكاميرا. جرب كاميرا الجهاز أو اختر صورة.');
    }
  }
  const finish = file => { if (file && s.el.open) { stop(); s.close(); receive(file); } };
  s.body.querySelectorAll('input').forEach(input => {
    input.onchange = () => finish(input.files[0]);
    input.oncancel = () => start();
  });
  s.body.onclick = e => {
    const native = e.target.closest('[data-native]');
    if (!native && !e.target.closest('[data-gallery]')) return;
    idle('اضغط إعادة المحاولة لاستئناف التصوير.');
    s.body.querySelector(native ? '[capture]' : 'input:not([capture])').click();
  };
  s.foot.querySelector('[data-retry]').onclick = start;
  s.foot.querySelector('[data-flip]').onclick = () => { facing = facing === 'environment' ? 'user' : 'environment'; start(); };
  shot.onclick = async () => {
    if (!video.videoWidth || !video.videoHeight) return;
    const id = generation;
    shot.disabled = true;
    try {
      const c = document.createElement('canvas');
      const k = Math.min(1, 2600 / Math.max(video.videoWidth, video.videoHeight));
      c.width = video.videoWidth * k;
      c.height = video.videoHeight * k;
      c.getContext('2d').drawImage(video, 0, 0, c.width, c.height);
      const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.94));
      if (!blob) throw new Error();
      if (generation === id) finish(new File([blob], 'camera-' + Date.now() + '.jpg', { type: 'image/jpeg' }));
    } catch { if (generation === id) idle('تعذر التقاط الصورة. استخدم كاميرا الجهاز.'); }
  };
  start();
}
