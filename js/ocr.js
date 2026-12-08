// Reading words from images and PDF files. Everything runs locally (works offline).
import { loadScript } from './util.js';

const local = p => new URL(`../vendor/${p}`, import.meta.url).href;
const TESSERACT = local('tesseract/tesseract.min.js');
const TESS_OPTIONS = {
  workerPath: local('tesseract/worker.min.js'),
  corePath: local('tesseract'),          // picks the SIMD or plain LSTM build
  langPath: local('tessdata'),
  workerBlobURL: false,                  // a real same-origin worker, so the service worker can serve it offline
};
const PDFJS = local('pdfjs/pdf.min.mjs');
const PDFJS_WORKER = local('pdfjs/pdf.worker.min.mjs');

function loadImg(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = e => { URL.revokeObjectURL(url); reject(e); };
    img.src = url;
  });
}

function toGray(canvas) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const d = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const p = d.data;
  for (let i = 0; i < p.length; i += 4) {
    const g = p[i] * 0.299 + p[i + 1] * 0.587 + p[i + 2] * 0.114;
    p[i] = p[i + 1] = p[i + 2] = g;
  }
  ctx.putImageData(d, 0, 0);
  return canvas;
}

/** Resized grayscale canvas: faster and usually more accurate OCR. */
export async function prepareImage(blob) {
  let src;
  try { src = await createImageBitmap(blob); } catch { src = await loadImg(blob); }
  const w0 = src.width;
  const h0 = src.height;
  const m = Math.max(w0, h0);
  const k = m > 2400 ? 2400 / m : (m < 1200 ? Math.min(2.5, 1400 / m) : 1);
  const c = document.createElement('canvas');
  c.width = Math.round(w0 * k);
  c.height = Math.round(h0 * k);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, c.width, c.height);
  src.close?.();
  return toGray(c);
}

/** One OCR engine reused for many pages (much faster than one per page). */
export async function createOcr(lang = 'eng') {
  await loadScript(TESSERACT);
  let report = () => {};
  const worker = await window.Tesseract.createWorker(lang, 1, {
    ...TESS_OPTIONS,
    logger: m => { if (m.status === 'recognizing text' && typeof m.progress === 'number') report(m.progress); },
  });
  return {
    async read(source, onProgress = () => {}) {
      report = onProgress;
      const { data } = await worker.recognize(source);
      report = () => {};
      return data;
    },
    stop: () => worker.terminate(),
  };
}

export async function recognize(source, lang = 'eng', onProgress = () => {}) {
  onProgress(0.02);
  const ocr = await createOcr(lang);
  try {
    onProgress(0.3);
    const data = await ocr.read(source, p => onProgress(0.3 + 0.7 * p));
    onProgress(1);
    return data;
  } finally {
    ocr.stop();
  }
}

/* ---------------- PDF ---------------- */
export const isPdf = f => f && (f.type === 'application/pdf' || /\.pdf$/i.test(f.name || ''));

let pdfjsPromise;
function pdfjs() {
  pdfjsPromise ||= import(PDFJS).then(lib => { lib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER; return lib; });
  return pdfjsPromise;
}

export async function openPdf(file) {
  const lib = await pdfjs();
  const data = new Uint8Array(await file.arrayBuffer());
  return lib.getDocument({ data, isEvalSupported: false }).promise;
}

/** Text of a page, or '' when the page is a scan (no text layer). */
export async function pdfPageText(doc, n) {
  const page = await doc.getPage(n);
  const tc = await page.getTextContent();
  let text = '';
  for (const it of tc.items) text += (it.str || '') + (it.hasEOL ? '\n' : ' ');
  text = text.normalize('NFKC').replace(/-\s*\n\s*/g, '');   // join words split at line ends
  page.cleanup();
  const letters = (text.match(/[A-Za-zء-ي]/g) || []).length;
  return letters >= 12 ? text : '';
}

/** A scanned page as a grayscale canvas for OCR. */
export async function pdfPageImage(doc, n) {
  const page = await doc.getPage(n);
  const base = page.getViewport({ scale: 1 });
  const scale = Math.min(3, 2200 / Math.max(base.width, base.height));
  const vp = page.getViewport({ scale });
  const c = document.createElement('canvas');
  c.width = Math.round(vp.width);
  c.height = Math.round(vp.height);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  page.cleanup();
  return toGray(c);
}

/* ---------------- words ---------------- */
const STOP_EN = new Set(('a an the and or but if of to in on at by for with from as is am are was were be been being it its '
  + 'this that these those i you he she we they me him her us them my your his our their do does did not no yes so than '
  + 'then there here what which who whom whose when where why how all any some can could will would shall should may '
  + 'might must have has had into out up down over under about').split(' '));
const STOP_AR = new Set('في من على إلى الى عن مع هذا هذه ذلك تلك التي الذي الذين هو هي هم أن ان إن كان كانت لا ما لم لن قد ثم أو او بل كل'.split(' '));

/** Unique words in reading order: [{ word, conf, stop }] — data is Tesseract output or { text }. */
export function extractWords(data, lang = 'eng') {
  const ar = lang === 'ara';
  const re = ar ? /[ء-ي]{2,}/g : /[A-Za-z][A-Za-z'’-]*[A-Za-z]|[A-Za-z]/g;
  const source = data.words?.length
    ? data.words.map(w => ({ t: w.text || '', c: w.confidence ?? 100 }))
    : [{ t: data.text || '', c: 100 }];
  const seen = new Map();
  const out = [];
  for (const { t, c } of source) {
    const text = ar ? t.replace(/[ً-ٟـ]/g, '') : t;
    for (let w of text.match(re) || []) {
      w = w.replace(/’/g, "'").replace(/^['-]+|['-]+$/g, '');
      if (!ar) {
        if (w.length < 2) continue;
        if (!/^[A-Z]{2,5}$/.test(w)) w = w.toLowerCase();
      }
      const k = w.toLowerCase();
      if (seen.has(k)) { const it = seen.get(k); it.conf = Math.max(it.conf, c); continue; }
      const it = { word: w, conf: c, stop: (ar ? STOP_AR : STOP_EN).has(k) };
      seen.set(k, it);
      out.push(it);
    }
  }
  return out.filter(i => i.conf >= 25);
}

/** Merges words from many pages, keeping first-seen order. */
export class WordCollector {
  constructor() { this.map = new Map(); this.list = []; }
  add(items) {
    for (const it of items) {
      const k = it.word.toLowerCase();
      const ex = this.map.get(k);
      if (ex) { ex.conf = Math.max(ex.conf, it.conf); continue; }
      const n = { ...it };
      this.map.set(k, n);
      this.list.push(n);
    }
  }
}
