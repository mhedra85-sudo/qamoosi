// A4 PDF export: pages are laid out in HTML (so Arabic shapes correctly),
// rasterised with html2canvas and assembled with jsPDF.
import { loadScript, esc, collator, fmtDate, downloadBlob } from './util.js';

const H2C = new URL('../vendor/html2canvas.min.js', import.meta.url).href;
const JSPDF = new URL('../vendor/jspdf.umd.min.js', import.meta.url).href;
const PAGE_W = 794;   // A4 at 96 dpi
const PAGE_H = 1123;

function pageEl({ title, subtitle, count, page, pages }) {
  const el = document.createElement('div');
  el.className = 'pdf-page';
  // left to right: the English word on the left, Arabic meanings and lesson to its right
  el.setAttribute('dir', 'ltr');
  el.innerHTML = `
    <div class="pdf-head">
      <div dir="auto">
        <div class="pdf-title">${esc(title)}</div>
        ${subtitle ? `<div class="pdf-sub">${esc(subtitle)}</div>` : ''}
      </div>
      <div class="pdf-meta" dir="rtl"><div>${fmtDate(Date.now())}</div><div><b>${count}</b> كلمة</div></div>
    </div>
    <table class="pdf-table">
      <colgroup><col class="c-n"><col class="c-w"><col class="c-m"><col class="c-l"></colgroup>
      <thead><tr><th class="c-n">#</th><th class="c-w">الكلمة</th><th class="c-m" dir="rtl">المعاني</th><th class="c-l" dir="rtl">الدرس</th></tr></thead>
      <tbody></tbody>
    </table>
    <div class="pdf-foot"><span class="en">${page ? `${page} / ${pages}` : ''}</span><span class="en" dir="ltr">H&amp;M</span></div>`;
  return el;
}

const rowHtml = (w, i, lessonName) => `<tr>
  <td class="c-n">${i + 1}</td>
  <td class="c-w">${esc(w.en)}</td>
  <td class="c-m" dir="rtl">${esc(w.ar.join('، '))}</td>
  <td class="c-l" dir="auto">${esc(lessonName(w) || '—')}</td>
</tr>`;

export async function exportPdf({ words, title = 'H&M', subtitle = '', lessonName = () => '', onProgress = () => {} }) {
  await Promise.all([loadScript(H2C), loadScript(JSPDF)]);
  await document.fonts.ready;

  const list = [...words].sort((a, b) => collator.compare(a.en, b.en));
  const host = document.createElement('div');
  host.className = 'pdf-host';
  document.body.appendChild(host);
  try {
    // 1) measure every row once, then split rows into pages
    const probe = pageEl({ title, subtitle, count: list.length });
    host.appendChild(probe);
    const tbody = probe.querySelector('tbody');
    tbody.innerHTML = list.map((w, i) => rowHtml(w, i, lessonName)).join('');
    const tableTop = probe.querySelector('.pdf-table').offsetTop;
    const headRow = probe.querySelector('thead').offsetHeight;
    const footH = probe.querySelector('.pdf-foot').offsetHeight + 12;
    const padBottom = parseFloat(getComputedStyle(probe).paddingBottom) || 0;
    const avail = PAGE_H - tableTop - headRow - footH - padBottom;
    const heights = [...tbody.rows].map(r => r.offsetHeight);
    probe.remove();

    const pages = [];
    let cur = [];
    let h = 0;
    heights.forEach((rh, i) => {
      if (cur.length && h + rh > avail) { pages.push(cur); cur = []; h = 0; }
      cur.push(i);
      h += rh;
    });
    if (cur.length) pages.push(cur);

    // 2) render each page
    const { jsPDF } = window.jspdf;
    const pdf = new jsPDF({ unit: 'pt', format: 'a4', compress: true });
    const pw = pdf.internal.pageSize.getWidth();
    const ph = pdf.internal.pageSize.getHeight();
    for (let p = 0; p < pages.length; p++) {
      const el = pageEl({ title, subtitle, count: list.length, page: p + 1, pages: pages.length });
      el.querySelector('tbody').innerHTML = pages[p].map(i => rowHtml(list[i], i, lessonName)).join('');
      host.appendChild(el);
      const canvas = await window.html2canvas(el, {
        scale: 2, backgroundColor: '#ffffff', logging: false, useCORS: true,
        width: PAGE_W, height: PAGE_H, windowWidth: 1200, windowHeight: 1400, scrollX: 0, scrollY: 0,
      });
      el.remove();
      if (p) pdf.addPage();
      pdf.addImage(canvas.toDataURL('image/jpeg', 0.92), 'JPEG', 0, 0, pw, ph, undefined, 'FAST');
      onProgress((p + 1) / pages.length);
    }
    return pdf;
  } finally {
    host.remove();
  }
}

export function savePdf(pdf, filename) {
  downloadBlob(pdf.output('blob'), filename);
}
