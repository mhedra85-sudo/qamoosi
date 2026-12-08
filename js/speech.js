// English pronunciation: smart (neural) voices when downloaded, otherwise the device's voices (Web Speech API).
import { lsGet, lsSet } from './util.js';
import * as neural from './neural.js';

const synth = 'speechSynthesis' in window ? window.speechSynthesis : null;
export const supported = !!synth || 'AudioContext' in window;
export { neural };

export const VOICES = [
  { id: 'f1', name: 'ليلى', g: 'f', i: 0 },
  { id: 'f2', name: 'سارة', g: 'f', i: 1 },
  { id: 'f3', name: 'نور', g: 'f', i: 2 },
  { id: 'm1', name: 'آدم', g: 'm', i: 0 },
  { id: 'm2', name: 'يوسف', g: 'm', i: 1 },
  { id: 'm3', name: 'عمر', g: 'm', i: 2 },
];

export const RATES = [
  { label: 'بطيء جدا', v: 0.55 },
  { label: 'بطيء', v: 0.78 },
  { label: 'عادي', v: 1 },
  { label: 'سريع', v: 1.25 },
  { label: 'سريع جدا', v: 1.55 },
];

const prefs = {
  voice: VOICES.some(v => v.id === lsGet('q:voice')) ? lsGet('q:voice') : 'f1',
  rate: Math.min(4, Math.max(0, parseInt(lsGet('q:rate', '2'), 10) || 0)),
  human: lsGet('q:human', '1') !== '0',   // real recordings for single words when available
  smart: lsGet('q:smart', '1') !== '0',   // smart voices, once their model is downloaded
};
export const getPrefs = () => ({ ...prefs });
export function setPrefs(p) {
  if (p.voice && VOICES.some(v => v.id === p.voice)) { prefs.voice = p.voice; lsSet('q:voice', p.voice); }
  if (p.rate != null && RATES[p.rate]) { prefs.rate = p.rate; lsSet('q:rate', String(p.rate)); }
  if (p.human != null) { prefs.human = !!p.human; lsSet('q:human', p.human ? '1' : '0'); }
  if (p.smart != null) { prefs.smart = !!p.smart; lsSet('q:smart', p.smart ? '1' : '0'); }
}
/** Will this accent be spoken by a smart voice? */
export const usesSmart = accent => prefs.smart && neural.isReady(accent === 'uk' ? 'uk' : 'us');
export const currentVoice = () => VOICES.find(v => v.id === prefs.voice) || VOICES[0];

let all = [];
function loadVoices() { try { all = synth.getVoices() || []; } catch { all = []; } }
if (synth) {
  loadVoices();
  if (synth.addEventListener) synth.addEventListener('voiceschanged', loadVoices);
  else synth.onvoiceschanged = loadVoices;
}

const FEMALE = new Set(('zira aria jenny michelle emma ava ana sara nancy jane amber ashley cora elizabeth monica susan hazel libby '
  + 'sonia maisie mia bella hollie abbie olivia samantha victoria allison karen moira tessa fiona kate serena martha stephanie '
  + 'catherine natasha clara emily heather salli joanna kendra kimberly ivy amy nicky zoe kathy vicki agnes shelley sandy flo '
  + 'grandma evelyn ellie lily sienna molly tara ruby joelle siri aurora ada linda heera kalpana neerja leah eva').split(' '));
const MALE = new Set(('david mark guy eric andrew brian christopher roger steffan davis jacob jason tony george ryan thomas alfie '
  + 'elliot ethan noah oliver alex fred daniel arthur aaron rishi gordon lee tom junior ralph albert bruce matthew joey justin '
  + 'kevin russell james william liam reed rocko grandpa eddy oscar harry jack henry luke sam evan nathan ravi richard sean hemant connor prabhat mitchell paul').split(' '));
const F_CODES = new Set(['sfg', 'iob', 'iog', 'tpc', 'tpf', 'gba', 'gbc', 'fis']);
const M_CODES = new Set(['iol', 'iom', 'tpd', 'gbb', 'gbd', 'rjs']);
const NOVELTY = /bad news|good news|bahh|bells|boing|bubbles|cellos|jester|organ|superstar|trinoids|whisper|wobble|zarvox|deranged|hysterical/i;

function genderOf(v) {
  const name = (v.name || '').toLowerCase();
  if (/^google us english$/.test(name)) return 'f';
  const tokens = (name + ' ' + (v.voiceURI || '').toLowerCase()).split(/[^a-z]+/).filter(Boolean);
  if (tokens.includes('female') || tokens.includes('woman')) return 'f';
  if (tokens.includes('male') || tokens.includes('man')) return 'm';
  for (const t of tokens) {
    if (FEMALE.has(t) || F_CODES.has(t)) return 'f';
    if (MALE.has(t) || M_CODES.has(t)) return 'm';
  }
  return '';
}

function quality(v) {
  const n = (v.name || '').toLowerCase();
  let s = 0;
  if (/natural|neural|online|premium|enhanced|wavenet|studio/.test(n)) s += 4;
  if (/google/.test(n)) s += 3;
  if (/microsoft/.test(n)) s += 1;
  if (/eloquence|eddy|flo|grandma|grandpa|reed|rocko|sandy|shelley|ralph|fred|junior|kathy|princess|agnes|bruce|vicki|albert/.test(n)) s -= 3;
  return s;
}

const langOf = v => (v.lang || '').replace('_', '-').toLowerCase();

function pick(accent, slot, localOnly = false) {
  // every English voice on the device is a candidate; the accent decides the order
  let pool = all.filter(v => langOf(v).startsWith('en') && !NOVELTY.test(v.name || ''));
  // online-only voices (e.g. Google / "Online (Natural)") fail without internet: use installed ones then
  if (localOnly) {
    const installed = pool.filter(v => v.localService !== false);
    if (installed.length) pool = installed;
  }
  const f = slot.g === 'f';
  // when a slot has to reuse a voice: a clearly different pitch and a slightly different pace
  const PITCH = f ? [1, 1.38, 0.78] : [1, 0.7, 1.25];
  const PACE = [1, 0.92, 1.08];
  const clamp = p => Math.min(2, Math.max(0.1, p));
  if (!pool.length) return { voice: null, pitch: clamp((f ? 1.2 : 0.8) * PITCH[slot.i]), rate: PACE[slot.i] };

  const g = v => { const x = genderOf(v); return x === slot.g ? 0 : x === '' ? 1 : 2; };
  const sorted = pool.slice().sort((a, b) => g(a) - g(b) || tierOf(a, accent) - tierOf(b, accent) || quality(b) - quality(a));
  const best = sorted[0];
  // pitch shift when the closest match is not the wanted gender
  const shift = g(best) === 2 ? (f ? 1.5 : 0.6) : g(best) === 1 ? (f ? 1.15 : 0.8) : 1;
  // every different voice of that gender, nearest accent first: one real voice per slot when possible
  const distinct = sorted.filter(v => g(v) === g(best));
  if (slot.i < distinct.length) return { voice: distinct[slot.i], pitch: shift, rate: 1 };
  // fewer voices than slots: reuse one, preferring an installed voice (online voices ignore pitch)
  const installed = distinct.filter(v => v.localService !== false);
  const base = installed.length ? installed[slot.i % installed.length] : distinct[slot.i % distinct.length];
  return { voice: base, pitch: clamp(shift * PITCH[slot.i]), rate: PACE[slot.i] };
}

// accent groups, closest first
const TIERS = {
  uk: [['en-gb'], ['en-ie', 'en-au', 'en-nz', 'en-za', 'en-in'], ['en']],
  us: [['en-us'], ['en-ca'], ['en']],
};
function tierOf(v, accent) {
  const l = langOf(v);
  const tiers = TIERS[accent === 'uk' ? 'uk' : 'us'];
  const t = tiers.findIndex(list => list.some(p => l.startsWith(p)));
  if (t < 0) return 9;
  return t + tiers[t].findIndex(p => l.startsWith(p)) / 10;   // order inside a group too (Irish before Indian…)
}

/** Which real voice each slot uses (for checking a device's voices). */
export function voicePlan() {
  if (!all.length) loadVoices();
  const plan = {};
  for (const accent of ['us', 'uk']) {
    for (const slot of VOICES) {
      const { voice, pitch, rate } = pick(accent, slot);
      plan[`${accent} ${slot.id}`] = `${voice ? voice.name.replace(/^Microsoft |\s*-.*$/g, '') + ' (' + voice.lang + ')' : 'default'} pitch ${pitch.toFixed(2)} pace ${rate.toFixed(2)}`;
    }
  }
  return plan;
}

let current = null; // keep a reference: Chrome may garbage-collect a running utterance

export function speak(text, accent = 'us', { onStart, onEnd } = {}, localOnly = navigator.onLine === false) {
  if (!text) return false;
  const acc = accent === 'uk' ? 'uk' : 'us';
  if (usesSmart(acc)) {
    try { synth?.cancel(); } catch { /* ignore */ }
    neural.say(text, acc, currentVoice().id, RATES[prefs.rate]?.v ?? 1, { onStart, onEnd })
      .then(ok => { if (!ok) systemSpeak(text, acc, { onStart, onEnd }, localOnly); });
    return true;
  }
  return systemSpeak(text, acc, { onStart, onEnd }, localOnly);
}

function systemSpeak(text, accent, { onStart, onEnd } = {}, localOnly = false) {
  if (!synth || !text) return false;
  if (!all.length) loadVoices();
  const { voice, pitch, rate } = pick(accent, currentVoice(), localOnly);
  const u = new SpeechSynthesisUtterance(text);
  u.lang = accent === 'uk' ? 'en-GB' : 'en-US';
  if (voice) u.voice = voice;
  u.pitch = pitch;
  u.rate = Math.min(3, (RATES[prefs.rate]?.v ?? 1) * rate);
  u.volume = 1;
  let started = false;
  u.onstart = () => { started = true; onStart?.(); };
  u.onend = () => { onEnd?.(); if (current === u) current = null; };
  u.onerror = e => {
    if (current === u) current = null;
    // a network voice that could not play: try again once with an installed voice
    if (!started && !localOnly && voice && voice.localService === false && e.error !== 'interrupted' && e.error !== 'canceled') {
      systemSpeak(text, accent, { onStart, onEnd }, true);
      return;
    }
    onEnd?.();
  };
  current = u;
  try { synth.resume(); } catch { /* ignore */ }
  if (synth.speaking || synth.pending) {
    synth.cancel();
    setTimeout(() => synth.speak(u), 60);
  } else {
    synth.speak(u);
  }
  return true;
}

export function stop() {
  neural.stop();
  try { synth?.cancel(); } catch { /* ignore */ }
}
