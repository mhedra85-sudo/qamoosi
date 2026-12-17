import { readOriented, markEdges, clearEntry } from './scan.js';
import { tokens, damaged, normalizeText } from './quality.js';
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

/**
 * Evens out the light of a photo: the paper's brightness around each point is estimated (the brightest pixels of
 * a small copy, spread a little and smoothed) and every pixel is divided by it. Shadows and dim corners become
 * white paper again while the text stays dark — the OCR's single threshold then works on the whole page.
 * On a phone photo with a shadow this took the result from 6/12 to 12/12 words. Skipped for dark images
 * (light text on a dark background), where the idea doesn't hold.
 */
export function flattenLight(canvas) {
  const W = canvas.width;
  const H = canvas.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const img = ctx.getImageData(0, 0, W, H);
  const px = img.data;
  let total = 0;
  for (let i = 0; i < px.length; i += 64) total += px[i];
  if (total / (px.length / 64) < 90) return canvas;
  const S = 8;
  const w = Math.ceil(W / S);
  const h = Math.ceil(H / S);
  const small = new Float32Array(w * h);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const v = px[(y * W + x) * 4];
      const k = ((y / S) | 0) * w + ((x / S) | 0);
      if (v > small[k]) small[k] = v;
    }
  }
  const spread = (src, R, pick) => {
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let acc = 0;
        let n = 0;
        for (let dy = -R; dy <= R; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= h) continue;
          for (let dx = -R; dx <= R; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= w) continue;
            const v = src[yy * w + xx];
            if (pick === 'max') { if (v > acc) acc = v; } else { acc += v; n++; }
          }
        }
        out[y * w + x] = pick === 'max' ? acc : acc / n;
      }
    }
    return out;
  };
  const bg = spread(spread(small, 3, 'max'), 2, 'mean');   // wider than a letter, then smoothed
  for (let y = 0; y < H; y++) {
    const row = Math.min(h - 1, (y / S) | 0) * w;
    for (let x = 0; x < W; x++) {
      const b = Math.max(40, bg[row + Math.min(w - 1, (x / S) | 0)]);
      const i = (y * W + x) * 4;
      const v = Math.min(255, (px[i] / b) * 255);
      px[i] = px[i + 1] = px[i + 2] = v;
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

/** Resized grayscale canvas with even light: faster and more accurate OCR. */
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
  return flattenLight(toGray(c));
}

// Pages are always READ with both languages, whichever words are then kept (extractWords picks English or
// Arabic): read as English only, the Arabic parts of a page (instructions, headings) came out as junk English
// letters ("ji", "SEY", "gs"…) that ended up in the word list. Same speed in tests.
const READ_LANGS = 'eng+ara';

/** One OCR engine reused for many pages (much faster than one per page). */
export async function createOcr(_lang = 'eng') {
  await loadScript(TESSERACT);
  let report = () => {};
  const worker = await window.Tesseract.createWorker(READ_LANGS, 1, {
    ...TESS_OPTIONS,
    logger: m => { if (m.status === 'recognizing text' && typeof m.progress === 'number') report(m.progress); },
  });
  return {
    async read(source, onProgress = () => {}, cancelled) {
      try {
        const data = await readOriented(source, async (canvas, progress) => {
          report = progress;
          return (await worker.recognize(canvas)).data;
        }, onProgress, cancelled);
        return markEdges(data, source.width, source.height);
      } finally { report = () => {}; }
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
  const content = tc.items.filter(it => it.str?.trim());
  if (content.length && content.every(it => it.transform && it.height > 0)) {
    text = rowsFromBoxes(content.map(it => ({ text:it.str, x:it.transform[4], y:-it.transform[5], h:it.height })))
      .map(row => row.text).join('\n');
  } else for (const it of tc.items) text += (it.str || '') + (it.hasEOL ? '\n' : ' ');
  text = normalizeText(text).replace(/-\s*\n\s*/g, '');   // join words split at line ends
  page.cleanup();
  const letters = (text.match(/[A-Za-zء-ي]/g) || []).length;
  return !damaged(text) && (letters >= 12 || (language(text) === 3 && letters >= 4)) ? text : '';
}

/** A scanned page as a grayscale canvas for OCR. */
export async function pdfPageImage(doc, n) {
  const page = await doc.getPage(n);
  const base = page.getViewport({ scale: 1 });   // (a scanned page: rendered, then read like a photo)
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
  return flattenLight(toGray(c));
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
  const source = data.words?.length
    ? data.words.map(w => ({ t: w.text || '', c: w.confidence ?? 0 }))
    : [{ t: data.text || '', c: 100 }];
  const seen = new Map();
  const out = [];
  for (const { t, c } of source) {
    if (c < 80) continue;
    if (!/\s/.test(t.trim()) && /[a-zء-ي][-‐‑]$|^[-‐‑][a-zء-ي]/i.test(t.trim())) continue;
    for (let w of tokens(t, ar)) {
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
  return out;
}

/** Merges words from many pages, keeping first-seen order. */
export class WordCollector {
  constructor() { this.map = new Map(); this.list = []; }
  add(items) {
    for (const it of items) {
      const k = it.word.toLowerCase();
      const ex = this.map.get(k);
      if (ex) {
        ex.conf = Math.max(ex.conf, it.conf);
        if (it.ar?.length) { ex.ar = [...new Set([...(ex.ar || []), ...it.ar])]; ex.stop = false; }
        continue;
      }
      const n = { ...it };
      this.map.set(k, n);
      this.list.push(n);
    }
  }
}

// Keep each bilingual row together even if OCR read the columns separately.
function rowsFromBoxes(boxes) {
  const rows = [];
  for (const box of boxes.sort((a,b) => a.y-b.y)) {
    let row = rows.at(-1);
    if (!row || Math.abs(row.y-box.y) > Math.min(row.h,box.h)*0.52) {
      row = { ...box, cells: [] };
      rows.push(row);
    }
    row.cells.push(box);
  }
  return rows.map(({cells}) => {
    const words = cells.sort((a,b) => a.x-b.x);
    // Arabic text within a PDF item is already logical. Only reverse item order.
    for (let i = 0; i < words.length;) {
      if (!/[ء-ي]/.test(words[i].text) || /[a-z]/i.test(words[i].text)) { i++; continue; }
      let j = i+1;
      while (j < words.length && /[ء-ي]/.test(words[j].text) && !/[a-z]/i.test(words[j].text)) j++;
      words.splice(i, j-i, ...words.slice(i,j).reverse());
      i = j;
    }
    return { text: words.map(w => w.text).join(' '), words };
  });
}

const language = s => (/[a-z]/i.test(s) ? 1 : 0) + (/[ء-غف-ي]/.test(s) ? 2 : 0);
const strip = s => s.trim().replace(/^(?:[\d٠-٩]+[.)-]\s*|[-=→←↔•–—:|,،;"“”\s])+/u,'')
  .replace(/[-=→←↔•–—:|,،;"“”\s]+$/u,'').replace(/\s+/g,' ');

function pair(line) {
  if (damaged(line) || language(line) !== 3) return null;
  const first = line.search(/[a-z]/i) < line.search(/[ء-غف-ي]/);
  const at = first ? line.search(/[ء-غف-ي]/) : line.search(/[a-z]/i);
  const left = strip(line.slice(0,at)), right = strip(line.slice(at));
  const [word,ar] = first ? [left,right] : [right,left];
  if (language(word)!==1 || language(ar)!==2 || !/[ء-غف-ي]{2}/.test(ar.replace(/[ً-ٟـ]/g,''))) return null;
  if (word.length > 800 || ar.length > 800 || /[^\p{L}\p{M}\p{N}\p{P}\s+]/u.test(word+ar)) return null;
  if (/^(english|word|words|sentence|sentences)$/i.test(word) && /^(العربية|عربي|الترجمة|المعنى|الكلمة|الجملة)$/.test(ar)) return null;
  if (!tokens(word,false).length && !/^[ai]$/i.test(word)) return null;
  return { word, ar: [ar], conf: 100, stop: false };
}

export function importEntries(data, lang = 'eng', plain = null) {
  if (data.words?.length && !data.words.every(w => w.bbox) && !data.lines?.length) return extractWords(data,lang).filter(clearEntry);
  const boxed = data.words?.length && data.words.every(w => w.bbox);
  const rows = boxed ? rowsFromBoxes(data.words.map(w => ({ text:w.text, confidence:w.confidence,
    x:w.bbox.x0, y:(w.bbox.y0+w.bbox.y1)/2, h:w.bbox.y1-w.bbox.y0 }))) :
    data.lines?.length ? data.lines : normalizeText(data.text).split(/\r?\n/).map(text => ({text}));
  const lines = rows.filter(l => l.text?.trim()).map(l => ({ ...l, text: normalizeText(l.text).trim() }));
  const confident = l => !l.words || l.words.every(w => !language(w.text) || w.confidence >= 80);
  const pairedLines = lines.length >= 2 && lines.length % 2 === 0 &&
    lines.every((l,i) => language(l.text) === (i%2 ? 2 : 1) && confident(l));
  const col = new WordCollector();
  for (let i=0; i<lines.length; i++) {
    const l = lines[i];
    const combined = pairedLines && i%2===0 ? pair(l.text+' | '+lines[i+1].text) : null;
    if (combined && (plain || clearEntry(combined))) { col.add([combined]); i++; continue; }
    // OCR often mistakes a sentence-initial capital I for a vertical rule.
    const row = boxed ? l.text.replace(/^\|\s+(?=(?:am|have|like|can|love|need|want|go|play|read|see|live|was|will|do|eat|drink|work|study|enjoy)\b)/i,'I ')
      .replace(/\s+([.؟!?])(?=[ء-ي])(.+)$/, ' $2$1') : l.text;
    const translated = confident(l) && pair(row);
    if (translated && (plain || clearEntry(translated))) { col.add([translated]); continue; }
    if (language(l.text)===3 && plain) {
      col.add(extractWords(l, lang));
      continue;
    }
    col.add(plain ? plain(l.text, lang, extractWords) : extractWords(l, lang));
  }
  return plain ? col.list : col.list.filter(clearEntry);
}
