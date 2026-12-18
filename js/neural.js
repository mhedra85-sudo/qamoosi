// Smart voices: Piper neural text-to-speech running on the device (ONNX Runtime + espeak-ng phonemizer).
// The engine ships with the app; the two voice models (US / UK) are downloaded once and kept for offline use.
import { loadScript, lsGet, lsSet } from './util.js';

const local = p => new URL(`../vendor/${p}`, import.meta.url).href;
const HF = 'https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/en/';
export const CACHE = 'qamoosi-voices';

export const MODELS = {
  us: { file: 'en_US/libritts_r/medium/en_US-libritts_r-medium.onnx', mb: 79 },
  uk: { file: 'en_GB/vctk/medium/en_GB-vctk-medium.onnx', mb: 77 },
};

export const modelUrls = Object.values(MODELS).flatMap(m => [HF + m.file, HF + m.file + '.json']);

// Default speaker numbers for the six voice slots: of the candidates below, the three girls and the three boys
// that differ most from each other (pitch Hz · brightness Hz · seconds for the test sentence), 2026-12-08.
// (Before, the girls were 175–223 Hz with similar tone and sounded alike.)
export const SPEAKERS = {
  // f1 315 (240 · 1085 · 2.43) · f2 840 (204 · 639 · 2.55) · f3 810 (179 · 884 · 1.87)
  // m1 465 (131 · 985 · 2.22) · m2 375 (110 · 505 · 2.21) · m3 36 (87 · 652 · 1.73)
  us: { f1: 315, f2: 840, f3: 810, m1: 465, m2: 375, m3: 36 },
  // f1 p261 (235 · 1129 · 2.91) · f2 p257 (200 · 895 · 2.11) · f3 p330 (176 · 824 · 3.54)
  // m1 p286 (130 · 1187 · 3.11) · m2 p272 (115 · 649 · 3.19) · m3 p245 (85 · 685 · 3.55)
  uk: { f1: 6, f2: 18, f3: 33, m1: 9, m2: 62, m3: 97 },
};

// Voices offered on the «اختيار الأصوات» screen: per accent, 10 girls and 10 boys, ordered from deep to high.
// Picked (2026-12-08) by synthesizing one sentence with every UK speaker and every 3rd US speaker, keeping the
// clean ones (steady voicing) and choosing the 10 most different by pitch, brightness and pace.
// [speaker number, pitch Hz]
export const CANDIDATES = {
  us: {
    f: [[345, 176], [810, 179], [0, 181], [180, 202], [840, 204], [108, 204], [624, 214], [285, 225], [351, 232], [315, 240]],
    m: [[36, 87], [438, 90], [870, 108], [375, 110], [804, 119], [609, 120], [42, 123], [465, 131], [549, 140], [363, 140]],
  },
  uk: {
    f: [[80, 156], [35, 172], [33, 176], [0, 176], [48, 188], [42, 199], [18, 200], [99, 214], [88, 216], [6, 235]],
    m: [[71, 81], [97, 85], [96, 91], [24, 91], [12, 99], [93, 101], [70, 109], [62, 115], [5, 128], [9, 130]],
  },
};

/** The speaker a voice slot uses: the user's own pick, else the default. */
const PICKS = 'q:speakers';
function picks() { try { return JSON.parse(lsGet(PICKS, '{}')) || {}; } catch { return {}; } }
export function speakerFor(accent, slot) {
  const p = picks()[accent]?.[slot];
  return Number.isInteger(p) ? p : SPEAKERS[accent][slot];
}
export const hasOwnPicks = accent => !!picks()[accent];
export function setSpeaker(accent, slot, id) {
  const p = picks();
  p[accent] = { ...(p[accent] || {}), [slot]: id };
  lsSet(PICKS, JSON.stringify(p));
}
export function resetSpeakers(accent) {
  const p = picks();
  delete p[accent];
  lsSet(PICKS, JSON.stringify(p));
}

/* ---------------- model files ---------------- */
const ready = { us: false, uk: false };
export const isReady = accent => !!ready[accent];

export async function refresh() {
  try {
    const c = await caches.open(CACHE);
    for (const a of Object.keys(MODELS)) {
      ready[a] = !!(await c.match(HF + MODELS[a].file)) && !!(await c.match(HF + MODELS[a].file + '.json'));
    }
  } catch { /* Cache Storage unavailable */ }
  return { ...ready };
}

export async function download(accent, onProgress = () => {}) {
  const m = MODELS[accent];
  const c = await caches.open(CACHE);
  for (const f of [m.file + '.json', m.file]) {
    const url = HF + f;
    if (await c.match(url)) continue;
    const res = await fetch(url);
    if (!res.ok || !res.body) throw new Error('HTTP ' + res.status);
    const total = +res.headers.get('Content-Length') || m.mb * 1e6;
    const reader = res.body.getReader();
    const parts = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      got += value.length;
      if (f.endsWith('.onnx')) onProgress(Math.min(0.99, got / total));
    }
    await c.put(url, new Response(new Blob(parts), { headers: { 'Content-Type': 'application/octet-stream' } }));
  }
  ready[accent] = true;
  onProgress(1);
}

export async function removeModel(accent) {
  const c = await caches.open(CACHE);
  await c.delete(HF + MODELS[accent].file);
  await c.delete(HF + MODELS[accent].file + '.json');
  ready[accent] = false;
  delete sessions[accent];
}

/* ---------------- engine ---------------- */
let ortPromise;
function ortLib() {
  ortPromise ||= loadScript(local('ort/ort.wasm.min.js')).then(() => {
    const o = window.ort;
    o.env.wasm.wasmPaths = local('ort/');
    o.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
    return o;
  });
  ortPromise.catch(() => { ortPromise = null; });
  return ortPromise;
}

// The phonemizer is a C program compiled to WebAssembly and run once per text. Its memory wears out after
// many runs (around 130 in tests it crashed with "memory access out of bounds", and the app then fell back to
// the plain system voices), so a fresh copy is started every RENEW texts and after any error.
const RENEW = 40;
let phonemizer = null;
let uses = 0;
let onLine = null;
async function getPhonemizer(fresh = false) {
  if (fresh || uses >= RENEW) { phonemizer = null; uses = 0; }
  if (phonemizer) return phonemizer;
  await loadScript(local('piper/piper_phonemize.js'));
  phonemizer = window.createPiperPhonemize({
    print: line => onLine?.(line),
    printErr: () => {},
    locateFile: f => local('piper/' + f),
  });
  phonemizer.catch(() => { phonemizer = null; });
  return phonemizer;
}

function runPhonemizer(m, text, voice) {
  uses++;
  return new Promise((resolve, reject) => {
    onLine = line => {
      onLine = null;
      try { resolve(JSON.parse(line).phoneme_ids); } catch (e) { reject(e); }
    };
    try {
      m.callMain(['-l', voice, '--input', JSON.stringify([{ text }]), '--espeak_data', '/espeak-ng-data']);
    } catch (e) { onLine = null; reject(e); }
    setTimeout(() => { if (onLine) { onLine = null; reject(new Error('phonemizer timeout')); } }, 8000);
  });
}

let queue = Promise.resolve();   // the phonemizer runs one text at a time
function phonemeIds(text, voice) {
  const job = queue.then(async () => {
    try {
      return await runPhonemizer(await getPhonemizer(), text, voice);
    } catch (e) {
      console.warn('phonemizer restarted', e);
      return runPhonemizer(await getPhonemizer(true), text, voice);   // once more with a fresh copy
    }
  });
  queue = job.catch(() => {});
  return job;
}

const sessions = {};
function model(accent) {
  sessions[accent] ||= (async () => {
    const o = await ortLib();
    const c = await caches.open(CACHE);
    const [cfg, onnx] = await Promise.all([c.match(HF + MODELS[accent].file + '.json'), c.match(HF + MODELS[accent].file)]);
    if (!cfg || !onnx) throw new Error('model not downloaded');
    const config = await cfg.json();
    const session = await o.InferenceSession.create(new Uint8Array(await onnx.arrayBuffer()), { executionProviders: ['wasm'] });
    return { o, config, session };
  })();
  sessions[accent].catch(() => { delete sessions[accent]; });
  return sessions[accent];
}

/** Raw audio for text: { pcm: Float32Array, sampleRate }. speaker = slot id (f1…m3) or a number. */
export async function synth(text, accent, speaker, rate = 1) {
  const { o, config, session } = await model(accent);
  const ids = await phonemeIds(text, config.espeak.voice);
  const inf = config.inference;
  const i64 = a => BigInt64Array.from(a.map(BigInt));
  const feeds = {
    input: new o.Tensor('int64', i64(ids), [1, ids.length]),
    input_lengths: new o.Tensor('int64', i64([ids.length]), [1]),
    scales: new o.Tensor('float32', Float32Array.from([inf.noise_scale, inf.length_scale / rate, inf.noise_w]), [3]),
  };
  if (config.num_speakers > 1) {
    const sid = typeof speaker === 'number' ? speaker : (speakerFor(accent, speaker) ?? 0);
    feeds.sid = new o.Tensor('int64', i64([sid]), [1]);
  }
  const out = await session.run(feeds);
  return { pcm: out.output.data, sampleRate: config.audio.sample_rate };
}

/* ---------------- playback ---------------- */
let ctx = null;
let current = null;
let token = 0;
const memo = new Map();   // recent results, so pressing the same button again is instant

export function prime() {
  try {
    ctx ||= new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === 'suspended') ctx.resume();
  } catch { /* no Web Audio */ }
}

export function stop() {
  token++;
  if (current) { const c = current; current = null; try { c.src.stop(); } catch { /* already stopped */ } c.done(); }
}

/** Speaks text with a smart voice. Resolves true when played, false on failure (caller falls back). */
export async function say(text, accent, slot, rate, { onStart, onEnd } = {}) {
  stop();
  const my = ++token;
  prime();
  try {
    const sid = typeof slot === 'number' ? slot : speakerFor(accent, slot);
    const key = `${accent}|${sid}|${rate}|${text}`;
    let res = memo.get(key);
    if (!res) {
      res = await synth(text, accent, sid, rate);
      memo.set(key, res);
      if (memo.size > 80) memo.delete(memo.keys().next().value);
    }
    if (my !== token) { onEnd?.(); return true; }      // another sound was requested meanwhile
    if (!ctx) return false;
    const buf = ctx.createBuffer(1, res.pcm.length, res.sampleRate);
    buf.copyToChannel(res.pcm instanceof Float32Array ? res.pcm : Float32Array.from(res.pcm), 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    return await new Promise(resolve => {
      let finished = false;
      const done = () => { if (finished) return; finished = true; onEnd?.(); resolve(true); };
      current = { src, done };
      src.onended = () => { if (current?.src === src) current = null; done(); };
      onStart?.();
      src.start();
    });
  } catch (e) {
    console.warn('smart voice failed', e);
    onEnd?.();
    return false;
  }
}
