// Development check, run with:  electron . --selftest=<out.json>
// Uses a throw-away profile (see main.js) and writes the results to a JSON file.
const fs = require('node:fs');
const { app } = require('electron');

const SCRIPT = `(async () => {
  const out = {};
  const wait = ms => new Promise(r => setTimeout(r, ms));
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
      ai.setKey('sk-ant-invalid-selftest');
      try { await ai.test(); out.ai = 'unexpected'; } catch (e) { out.ai = e.kind + ': ' + e.message; }
      ai.clearKey();
      await import('/js/quiz.js');
      const g = await import('/js/grammar.js');
      out.grammarFormat = g.formatBody('## Title\\n- **point**');
    } catch (e) { out.newFeatures = 'ERR ' + (e && e.message || e); }
    const sp = await import('/js/speech.js');
    out.voicePlan = sp.voicePlan();
    const { exportPdf } = await import('/js/pdf.js');
    const pdf = await exportPdf({ words: store.state.words, title: 'قاموسي', subtitle: 'test', lessonName: w => store.lessonName(w.lessonId) });
    out.pdfBytes = pdf.output('blob').size;
    out.external = performance.getEntriesByType('resource').map(e => new URL(e.name).host).filter(h => h !== location.host);
  } catch (e) { out.error = String(e && e.stack || e); }
  return out;
})()`;

module.exports = (win, outFile) => {
  const finish = data => {
    try { fs.writeFileSync(outFile, JSON.stringify(data, null, 2)); } catch { /* ignore */ }
    app.exit(0);
  };
  setTimeout(() => finish({ error: "timeout" }), 300000);
  win.webContents.once('did-finish-load', async () => {
    try { finish(await win.webContents.executeJavaScript(SCRIPT)); } catch (e) { finish({ error: String(e) }); }
  });
};
