// Smart voices: Piper neural text-to-speech running on the device (ONNX Runtime + espeak-ng phonemizer).
// The engine ships with the app; the two voice models (US / UK) are downloaded once and kept for offline use.
import { loadScript } from './util.js';

const local = p => new URL(`../vendor/${p}`, import.meta.url).href;
const HF = 'https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/en/';
const CACHE = 'qamoosi-voices';

export const MODELS = {
  us: { file: 'en_US/libritts_r/medium/en_US-libritts_r-medium.onnx', mb: 79 },
  uk: { file: 'en_GB/vctk/medium/en_GB-vctk-medium.onnx', mb: 77 },
};

// Speaker numbers inside each multi-speaker model for the six voice slots.
// Chosen by measuring the generated audio: f* have a female pitch, m* a male pitch, all clearly apart.
export const SPEAKERS = {
  // LibriTTS-R readers: the clearest of 101 measured, with pitches kept apart.
  // f1 7766 (232 Hz) · f2 1851 (272 Hz) · f3 4490 (251 Hz) · m1 3230 (107 Hz) · m2 7134 (130 Hz) · m3 8772 (120 Hz)
  us: { f1: 108, f2: 351, f3: 396, m1: 342, m2: 198, m3: 297 },
  // VCTK speakers from Southern England / the London area.
  // f1 p228 (206 Hz) · f2 p240 (240 Hz) · f3 p229 (181 Hz) · m1 p226 (116 Hz) · m2 p273 (149 Hz) · m3 p274 (100 Hz)
  uk: { f1: 90, f2: 86, f3: 85, m1: 95, m2: 19, m3: 10 },
};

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

let phonemizer = null;
let onLine = null;
async function getPhonemizer() {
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

let queue = Promise.resolve();   // the phonemizer runs one text at a time
function phonemeIds(text, voice) {
  const job = queue.then(async () => {
    const m = await getPhonemizer();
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
    const sid = typeof speaker === 'number' ? speaker : (SPEAKERS[accent][speaker] ?? 0);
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
    const key = `${accent}|${slot}|${rate}|${text}`;
    let res = memo.get(key);
    if (!res) {
      res = await synth(text, accent, slot, rate);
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
