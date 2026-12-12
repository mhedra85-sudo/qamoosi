// Development check, run with:  electron . --selftest=<out.json>   (or dist/win-unpacked/Qamoosi.exe --selftest=…)
// Uses a throw-away profile (see main.js), writes the results to a JSON file, and exits with code 1 when a check
// fails (the list is in "failures"). Checks that need the internet are only required when the PC is online.
const fs = require('node:fs');
const { app } = require('electron');

const SCRIPT = `(async () => {
  const out = {};
  const wait = ms => new Promise(r => setTimeout(r, ms));
  out.csp = [];
  document.addEventListener('securitypolicyviolation', e => out.csp.push(e.violatedDirective + ' ' + (e.blockedURI || '')));
  out.online = navigator.onLine;
  try {
    for (let i = 0; i < 40 && !document.querySelector('#main *'); i++) await wait(100);
    out.title = document.title;
    out.fonts = (await document.fonts.ready, [...document.fonts].filter(f => f.status === 'loaded').map(f => f.family));
    const store = await import('/js/store.js');
    const l = await store.addLesson('الدرس 1');
    await store.saveWord({ en: 'river', ar: ['نهر'], lessonId: l.id });
    out.saved = store.state.words.map(w => w.en + ':' + w.ar.join('/'));
    out.voices = speechSynthesis.getVoices().map(v => v.name + ' ' + v.lang);
    for (let i = 0; i < 20 && !out.voices.length; i++) { await wait(150); out.voices = speechSynthesis.getVoices().map(v => v.name + ' ' + v.lang); }
    const c = document.createElement('canvas'); c.width = 1000; c.height = 260;
    const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, 1000, 260); x.fillStyle = '#111';
    x.font = '52px Georgia'; x.fillText('Desktop test: river, mountain', 40, 150);
    const ocr = await import('/js/ocr.js');
    const data = await ocr.recognize(await ocr.prepareImage(await new Promise(r => c.toBlob(r))), 'eng');
    out.ocr = ocr.extractWords(data, 'eng').map(w => w.word);
    await new Promise((res, rej) => { const s = document.createElement('script'); s.src = '/vendor/jspdf.umd.min.js'; s.onload = res; s.onerror = rej; document.head.appendChild(s); });
    const jd = new window.jspdf.jsPDF(); jd.text('Page one: harbour and anchor', 20, 30); jd.addPage(); jd.text('Page two: lighthouse', 20, 30);
    const pdfDoc = await ocr.openPdf(new File([jd.output('blob')], 't.pdf', { type: 'application/pdf' }));
    out.pdfImport = [];
    for (let p = 1; p <= pdfDoc.numPages; p++) out.pdfImport.push(...ocr.extractWords({ text: await ocr.pdfPageText(pdfDoc, p) }, 'eng').map(w => w.word));
    try {
      const au = await import('/js/audio.js');
      const r = await au.lookup('apple');
      const blob = await (await fetch(r.uk)).blob();
      out.human = { ipa: r.ipa, us: !!r.us, uk: !!r.uk, ukBytes: blob.size };
    } catch (e) { out.human = 'ERR ' + e.message; }
    try {
      const im = await import('/js/images.js');
      out.picture = !!(await im.lookup('apple'));
      const se = await import('/js/sentence.js');
      const tr = await import('/js/translate.js');
      const ex = await se.findExamples('weather', 2);
      out.examples = await Promise.all((ex || []).map(async e => e + ' || ' + await tr.translateText(e)));
      const ai = await import('/js/ai.js');
      ai.setProvider('claude');
      ai.setKey('sk-ant-invalid-selftest', 'claude');
      try { await ai.test(); out.ai = 'unexpected'; } catch (e) { out.ai = e.kind + ': ' + e.message; }
      ai.clearKey('claude');
      localStorage.removeItem('q:aiProvider');
      await import('/js/quiz.js');
      const g = await import('/js/grammar.js');
      out.grammarFormat = g.formatBody('## Title\\n- **point**');
    } catch (e) { out.newFeatures = 'ERR ' + (e && e.message || e); }
    const sp = await import('/js/speech.js');
    out.voicePlan = sp.voicePlan();
    const { exportPdf } = await import('/js/pdf.js');
    const pdf = await exportPdf({ words: store.state.words, title: 'H&M', subtitle: 'test', lessonName: w => store.lessonName(w.lessonId) });
    out.pdfBytes = pdf.output('blob').size;
    // 1.2: backup round trip (validate what export produces) and the sync pager module
    const bk = await import('/js/backup.js');
    const v = bk.validateBackup(JSON.parse(JSON.stringify(await bk.exportBackup())));
    out.backup = { words: v.counts.words, skipped: Object.values(v.skipped).reduce((a, b) => a + b, 0) };
    out.pager = typeof (await import('/js/pager.js')).pullAll;
    out.storage = (await import('/js/db.js')).mode();
    // copying the group code: the clipboard API must be allowed for the app's page
    try { out.clipboard = (await (await import('/js/ui.js')).copyText('HM-COPY-TEST')) ? 'ok' : 'blocked'; } catch (e) { out.clipboard = 'ERR ' + e.message; }
    out.external = performance.getEntriesByType('resource').map(e => new URL(e.name).host).filter(h => h !== location.host);
  } catch (e) { out.error = String(e && e.stack || e); }
  return out;
})()`;

function failures(o) {
  const f = [];
  const need = (cond, what) => { if (!cond) f.push(what); };
  need(!o.error, 'error: ' + o.error);
  need(o.title === 'H&M', 'title');
  need((o.saved || []).includes('river:نهر'), 'save a word');
  need(['river', 'mountain'].every(w => (o.ocr || []).includes(w)), 'read words from a picture (OCR)');
  need(['harbour', 'lighthouse'].every(w => (o.pdfImport || []).includes(w)), 'read words from a PDF');
  need(o.pdfBytes > 1000, 'export a PDF');
  need(/<h4/.test(o.grammarFormat || ''), 'grammar formatting');
  need(o.backup && o.backup.words >= 1 && o.backup.skipped === 0, 'backup round trip');
  need(o.pager === 'function', 'sync pager');
  need(o.storage === 'idb', 'IndexedDB storage');
  need(o.clipboard === 'ok', 'copy to the clipboard: ' + o.clipboard);
  need(!(o.csp || []).length, 'security policy blocked: ' + (o.csp || []).join(', '));
  if (o.online) {
    need(o.human && o.human.us && o.human.uk, 'human pronunciation (online)');
    need(o.picture === true, 'word picture (online)');
    need((o.examples || []).length > 0, 'example sentences (online)');
    need(/^key:/.test(o.ai || ''), 'AI connection gives a clear key error (online)');
  }
  return f;
}

module.exports = (win, outFile) => {
  const finish = data => {
    data.failures = failures(data);
    try { fs.writeFileSync(outFile, JSON.stringify(data, null, 2)); } catch { /* ignore */ }
    app.exit(data.failures.length ? 1 : 0);
  };
  setTimeout(() => finish({ error: "timeout" }), 300000);
  win.webContents.once('did-finish-load', async () => {
    // userGesture: the script runs as if the user had clicked (copying to the clipboard needs that, like in the app)
    try { finish(await win.webContents.executeJavaScript(SCRIPT, true)); } catch (e) { finish({ error: String(e) }); }
  });
};
