import { lsGet, lsSet, esc, uid, fmtDate, downloadBlob } from './util.js';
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

const permissionHelp = `<p>لو مش لاقي إذن الكاميرا باسم القاموس، راجع إذن المتصفح اللي فتحت منه الرابط.</p>
<p><b>أندرويد</b> افتح Chrome ← الإعدادات ← إعدادات المواقع ← الكاميرا. اسمح لموقع القاموس، وتأكد إن إذن الكاميرا متاح للمتصفح في إعدادات الهاتف.</p>
<p><b>آيفون</b> افتح رابط القاموس في Safari وراجع إذن الكاميرا في إعدادات الموقع.</p>
<p>لو فتحت الرابط داخل تطبيق مراسلة، جرّب فتحه في المتصفح مباشرة. تقدر كمان تصوّر بكاميرا الهاتف وتختار الصورة هنا.</p>`;

export function cameraSettings() {
  const s = sheet({ title: 'إعدادات الكاميرا', cls: 'small' });
  const mode = lsGet('q:cameraMode', 'auto');
  s.body.innerHTML = `<label class="field"><span>عند الضغط على تصوير</span>
    <select class="select" data-mode><option value="auto">اختيار طريقة التصوير على الموبايل</option>
    <option value="device">كاميرا الجهاز مباشرة</option><option value="live">معاينة داخل القاموس</option></select></label>
    <p data-permission></p>${permissionHelp}`;
  const select = s.body.querySelector('select');
  select.value = mode;
  s.setFoot('<button class="btn primary grow">حفظ</button>');
  s.foot.querySelector('button').onclick = () => { lsSet('q:cameraMode', select.value); s.close(); };
  const info = s.body.querySelector('[data-permission]');
  info.textContent = navigator.mediaDevices?.getUserMedia ? 'المتصفح هو اللي بيطلب الإذن عند بدء المعاينة.' : 'المعاينة غير متاحة هنا. اختر كاميرا الجهاز.';
  navigator.permissions?.query?.({ name: 'camera' }).then(p => {
    info.textContent = 'إذن المعاينة في المتصفح — ' + ({granted:'مسموح',denied:'محظور',prompt:'يُطلب عند الاستخدام'}[p.state] || p.state);
  }).catch(() => {});
}



export function camera(receive) {
  const mode = lsGet('q:cameraMode', 'auto');
  const mobile = matchMedia('(pointer: coarse)').matches || navigator.maxTouchPoints > 0;
  let timeout;
  let stream, generation = 0;
  let facing = 'environment';
  const stop = () => {
    clearTimeout(timeout);
    generation++;
    stream?.getTracks().forEach(t => t.stop());
    stream = null;
  };
  const s = sheet({ title: 'تصوير', cls: 'cam-sheet', onClose: stop });
  s.el.addEventListener('cancel', stop);
  s.el.addEventListener('click', e => { if (e.target.closest('[data-close]')) stop(); });
  s.body.innerHTML = `<div class="cam"><video playsinline autoplay muted></video><div class="cam-err">جارٍ فتح الكاميرا…</div></div>
    <div class="doc-actions cam-options">
      <label class="btn primary">كاميرا الجهاز<input type="file" accept="image/*" capture="environment" aria-label="كاميرا الجهاز"></label>
      <button class="btn" data-preview>معاينة داخل القاموس</button>
      <label class="btn">اختيار صورة<input type="file" accept="image/*" aria-label="اختيار صورة"></label>
      <button class="btn ghost" data-settings>إعدادات الكاميرا</button>
    </div>
    <details class="cam-help"><summary>الكاميرا مش بتفتح؟</summary>${permissionHelp}</details>`;
  s.setFoot(`<button class="icon-btn lg" data-flip aria-label="تبديل الكاميرا">${icon('flip')}</button>
    <button class="shutter" disabled data-shot aria-label="تصوير"></button>
    <button class="icon-btn lg" data-retry aria-label="إعادة المحاولة">${icon('refresh')}</button>`);
  const preview = s.body.querySelector('.cam');
  const help = s.body.querySelector('.cam-help');
  const showOptions = () => {
    stop();
    preview.hidden = s.foot.hidden = true;
    video.srcObject = null;
  };
  const video = s.body.querySelector('video');
  const status = s.body.querySelector('.cam-err');
  const shot = s.foot.querySelector('[data-shot]');
  const idle = message => {
    stop();
    video.srcObject = null;
    shot.disabled = true;
    status.hidden = false;
    status.textContent = message;
    preview.classList.add('waiting');
  };
  async function start() {
    preview.hidden = s.foot.hidden = false;
    help.open = false;
    idle('جارٍ فتح الكاميرا…');
    const id = generation;
    if (!navigator.mediaDevices?.getUserMedia) {
      help.open = true;
      status.textContent = 'استخدم كاميرا الجهاز أو اختر صورة.';
      return;
    }
    try {
      timeout = setTimeout(() => {
        if (id !== generation) return;
        idle('لم تبدأ المعاينة. جرّب كاميرا الجهاز.');
        help.open = true;
      }, 12000);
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
      clearTimeout(timeout);
      preview.classList.remove('waiting');
      status.hidden = true;
      shot.disabled = false;
      pending.getVideoTracks()[0].onended = () => { if (id === generation) idle('توقفت الكاميرا. أعد المحاولة.'); };
    } catch (e) {
      if (id !== generation) return;
      help.open = true;
      idle(e.name === 'NotAllowedError' ? 'اسمح بالوصول للكاميرا من الإعدادات أو استخدم كاميرا الجهاز.' : 'تعذر فتح الكاميرا. جرب كاميرا الجهاز أو اختر صورة.');
    }
  }
  const finish = file => { if (file && s.el.open) { stop(); s.close(); receive(file); } };
  s.body.querySelectorAll('input').forEach(input => {
    input.onchange = () => finish(input.files[0]);
    input.onclick = () => { input.value = ''; showOptions(); };
  });
  s.body.querySelector('[data-preview]').onclick = start;
  s.body.querySelector('[data-settings]').onclick = () => { showOptions(); cameraSettings(); };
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
  if (mode === 'live' || (!mobile && mode === 'auto')) start();
  else {
    showOptions();
    if (mode === 'device') s.body.querySelector('[capture]').click();
  }
}

// Read both stores in one snapshot, without converting the file contents to text.
export async function snapshotDocuments() {
  const rows = [];
  await transaction('readonly', (meta, files) => {
    const req = meta.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      const item = cursor.value;
      const file = files.get(cursor.key);
      file.onsuccess = () => rows.push({ ...item, blob: file.result });
      cursor.continue();
    };
  });
  return rows;
}

export async function insertDocuments(rows) {
  if (!rows.length) return;
  await transaction('readwrite', (meta, files) => {
    for (const {blob, ...item} of rows) {
      meta.add(item, item.id);
      files.add(new File([blob], item.name, {type:blob.type, lastModified:item.time}), item.id);
    }
  });
}

export async function undoDocuments(rows) {
  if (!rows.length) return;
  await transaction('readwrite', (meta, files) => {
    for (const {id} of rows) { meta.delete(id); files.delete(id); }
  });
}
