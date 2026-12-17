import { vocabulary } from './lexicon.js';
import { normalizeText, tokens, damaged } from './quality.js';

const names = new Set('egypt egyptian egyptians cairo alexandria luxor aswan nile giza sinai london english arabic africa african asia europe monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december'.split(' '));

export function known(word) {
  const w = word.toLowerCase().replace(/’/g,"'");
  return vocabulary.has(w) || names.has(w) ||
    (w.includes('-') && w.split('-').every(p => p.length > 1 && vocabulary.has(p))) ||
    (/^.+('s|'m|'ll|'d|'ve|'re)$/.test(w) && vocabulary.has(w.split("'")[0]));
}

export function clearEntry(entry) {
  if (!/[a-z]/i.test(entry.word)) return true;
  if (!entry.ar?.length) return known(entry.word) && (entry.word.length > 3 || entry.conf >= 88);
  const parts = entry.word.match(/[a-z]+(?:['’-][a-z]+)*/gi) || [];
  return parts.length > 0 && parts.every(known) && !/[a-z]\d|\d[a-z]/i.test(entry.word);
}

function score(data) {
  let en = 0, ar = 0, letters = 0;
  for (const w of data.words || []) {
    const text = normalizeText(w.text);
    if (!/[a-zء-ي]/i.test(text)) continue;
    letters++;
    if (!(w.confidence >= 82) || damaged(text)) continue;
    if (tokens(text, false).some(t => t.length >= 3 && known(t))) en++;
    else if (w.confidence >= 88 && tokens(text,true).some(t => t.length >= 3)) ar++;
  }
  const points = en * 3 + ar;
  return { rank: points * ((en + ar) / (letters || 1)), en, ar, letters };
}

function rotate(src, angle) {
  if (!angle) return src;
  const c = document.createElement('canvas');
  const sideways = angle % 180 !== 0;
  c.width = sideways ? src.height : src.width;
  c.height = sideways ? src.width : src.height;
  const ctx = c.getContext('2d');
  ctx.translate(c.width/2,c.height/2);
  ctx.rotate(angle*Math.PI/180);
  ctx.drawImage(src,-src.width/2,-src.height/2);
  return c;
}

// Reuse one worker. A clear upright page only needs one pass.
export async function readOriented(src, read, progress, cancelled = () => false) {
  let best, rank = -1;
  const angles = [0,180,90,270];
  for (const [index,angle] of angles.entries()) {
    if (cancelled()) throw new DOMException('Stopped','AbortError');
    const image = rotate(src,angle);
    let data;
    try { data = await read(image, p => progress((index+p)/4)); }
    finally { if (image !== src) image.width = image.height = 1; }
    const {rank:value,en,ar,letters} = score(data);
    if (value > rank) {
      rank = value;
      best = data;
      best.rotation = angle;
    }
    if ((en >= 2 || (en === 1 && letters === 1) || (ar >= 3 && en === 0)) && (en+ar) / letters >= .65) break;
  }
  progress(1);
  return best;
}

export function markEdges(data, width, height) {
  const side = data.rotation % 180 !== 0;
  const w = side ? height : width, h = side ? width : height;
  for (const word of data.words || []) {
    const b = word.bbox;
    if (!b) continue;
    if (b.x0 <= 1 || b.y0 <= 1 || b.x1 >= w-1 || b.y1 >= h-1) word.confidence = 0;
  }
  return data;
}
