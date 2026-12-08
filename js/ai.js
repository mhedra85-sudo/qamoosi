// Smart features with the user's own key for one AI company of their choice:
// Gemini (Google), ChatGPT (OpenAI) or Claude (Anthropic).
// The key stays on this device; requests go straight from the device to that company.
import { lsGet, lsSet, isOnline } from './util.js';

export const PROVIDERS = {
  gemini: { name: 'Gemini', link: 'https://aistudio.google.com/apikey', hint: 'AIza…', free: true },
  openai: { name: 'ChatGPT', link: 'https://platform.openai.com/api-keys', hint: 'sk-…' },
  claude: { name: 'Claude', link: 'https://console.anthropic.com/settings/keys', hint: 'sk-ant-…' },
};
export const PROVIDER_ORDER = ['gemini', 'openai', 'claude'];

// Models, best first. If a company retires one, the next is tried.
const MODELS = {
  claude: ['claude-opus-5-5'],
  openai: ['gpt-5-mini', 'gpt-4.1-mini', 'gpt-4o-mini'],
  gemini: ['gemini-flash-latest', 'gemini-2.5-flash', 'gemini-2.0-flash'],
};
const working = {};   // provider → the model that answered last

const SDK = new URL('../vendor/anthropic/sdk.mjs', import.meta.url).href;
const keyName = p => (p === 'claude' ? 'q:aiKey' : `q:aiKey:${p}`);   // Claude keeps the key name of older versions

export class AiError extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }
}

/** The chosen company ('' until the user picks one). Older versions only had Claude. */
export function provider() {
  const p = lsGet('q:aiProvider', '');
  if (PROVIDERS[p]) return p;
  return lsGet('q:aiKey', '') ? 'claude' : '';
}
export const providerName = (p = provider()) => PROVIDERS[p]?.name || '';
export const hasKey = (p = provider()) => !!(p && lsGet(keyName(p), ''));
export function setProvider(p) { if (PROVIDERS[p]) lsSet('q:aiProvider', p); }
export function setKey(k, p = provider()) { if (p) lsSet(keyName(p), String(k || '').trim()); claudeClient = null; }
export function clearKey(p = provider()) { try { localStorage.removeItem(keyName(p)); } catch { /* ignore */ } claudeClient = null; }

const key = p => lsGet(keyName(p), '');
const ready = () => {
  const p = provider();
  if (!hasKey(p)) throw new AiError('key', 'اختر شركة وأضف المفتاح');
  if (!isOnline()) throw new AiError('offline', 'غير متصل');
  return p;
};
const keyError = p => new AiError('key', `مفتاح ${providerName(p)} غير صحيح`);
const apiError = (p, msg = '') => new AiError('api', `تعذر الاتصال بـ ${providerName(p)}${msg ? ': ' + msg : ''}`);
const rateError = () => new AiError('rate', 'ضغط كبير أو انتهى الحد المسموح، حاول بعد قليل');
const refusal = p => new AiError('refusal', `${providerName(p)} لم يستطع تنفيذ الطلب`);
const tooLong = () => new AiError('length', 'الطلب طويل جداً، قسّمه');

/* ================= Claude (official library) ================= */
let lib = null;
let claudeClient = null;
async function claude() {
  lib ||= (await import(SDK)).default;
  claudeClient ||= new lib({ apiKey: key('claude'), dangerouslyAllowBrowser: true, maxRetries: 2 });
  return claudeClient;
}
function claudeFriendly(e) {
  if (e instanceof AiError || !lib) return e;
  if (e instanceof lib.AuthenticationError || e instanceof lib.PermissionDeniedError) return keyError('claude');
  if (e instanceof lib.RateLimitError) return rateError();
  if (e instanceof lib.APIConnectionError) return new AiError('offline', 'غير متصل');
  if (e instanceof lib.BadRequestError) return new AiError('request', 'تعذر الطلب: ' + (e.error?.error?.message || e.message));
  if (e instanceof lib.APIError) return apiError('claude');
  return e;
}
const claudeText = msg => msg.content.filter(b => b.type === 'text').map(b => b.text).join('');

async function claudeAsk({ system, prompt, schema, effort, maxTokens }) {
  const c = await claude();
  try {
    const msg = await c.beta.messages.create({
      model: MODELS.claude[0],
      max_tokens: maxTokens,
      system,
      messages: [{ role: 'user', content: prompt }],
      output_config: { effort, ...(schema ? { format: { type: 'json_schema', schema } } : {}) },
      // if a request is declined by a safety check, the API retries it on a fallback model
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    if (msg.stop_reason === 'refusal') throw refusal('claude');
    if (msg.stop_reason === 'max_tokens') throw tooLong();
    const text = claudeText(msg);
    return schema ? JSON.parse(text) : text;
  } catch (e) { throw claudeFriendly(e); }
}

async function claudeChat(system, history, onText) {
  const c = await claude();
  try {
    const stream = c.beta.messages.stream({
      model: MODELS.claude[0],
      max_tokens: 16000,
      system,
      messages: history,
      output_config: { effort: 'low' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    stream.on('text', (_, snapshot) => onText(snapshot));
    const msg = await stream.finalMessage();
    if (msg.stop_reason === 'refusal') throw refusal('claude');
    return claudeText(msg);
  } catch (e) { throw claudeFriendly(e); }
}

/* ================= ChatGPT and Gemini (web APIs) ================= */
async function post(url, headers, body) {
  try {
    return await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  } catch {
    throw new AiError('offline', 'غير متصل');
  }
}
const errorText = async r => { try { const j = await r.clone().json(); return j.error?.message || j[0]?.error?.message || ''; } catch { return ''; } };

/** Reads a "server-sent events" stream: calls onData with each parsed `data:` line. */
async function readEvents(r, onData) {
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const d = line.slice(5).trim();
      if (d === '[DONE]') return;
      let data;
      try { data = JSON.parse(d); } catch { continue; /* not JSON */ }
      onData(data);   // may throw (e.g. a refusal) — that ends the stream
    }
  }
}

/** Tries each model until one exists for this key. */
async function withModels(p, call) {
  const list = working[p] ? [working[p], ...MODELS[p].filter(m => m !== working[p])] : MODELS[p];
  let last = null;
  for (const model of list) {
    const r = await call(model);
    if (r.ok) { working[p] = model; return r; }
    const msg = await errorText(r);
    if (r.status === 401 || r.status === 403 || /api key|api_key|invalid.*key/i.test(msg)) throw keyError(p);
    if (r.status === 429) throw rateError();
    // model unknown or not available for this key: try the next one
    if (r.status === 404 || (r.status === 400 && /model/i.test(msg))) { last = msg; continue; }
    throw apiError(p, msg);
  }
  throw apiError(p, last || '');
}

function openaiBody(model, system, messages, { json = false, maxTokens = 16000, stream = false } = {}) {
  const body = { model, messages: [{ role: 'system', content: system }, ...messages], max_completion_tokens: maxTokens };
  if (/^(gpt-5|o\d)/.test(model)) body.reasoning_effort = 'low';
  if (json) body.response_format = { type: 'json_object' };
  if (stream) body.stream = true;
  return body;
}
const openaiHeaders = () => ({ Authorization: `Bearer ${key('openai')}` });
const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';

async function openaiAsk({ system, prompt, json, maxTokens }) {
  const r = await withModels('openai', model => post(OPENAI_URL, openaiHeaders(), openaiBody(model, system, [{ role: 'user', content: prompt }], { json, maxTokens })));
  const j = await r.json();
  const ch = j.choices?.[0];
  if (ch?.finish_reason === 'length') throw tooLong();
  if (ch?.finish_reason === 'content_filter' || ch?.message?.refusal) throw refusal('openai');
  return ch?.message?.content || '';
}

async function openaiChat(system, history, onText) {
  const r = await withModels('openai', model => post(OPENAI_URL, openaiHeaders(), openaiBody(model, system, history, { stream: true })));
  let text = '';
  await readEvents(r, d => {
    const t = d.choices?.[0]?.delta?.content;
    if (t) { text += t; onText(text); }
  });
  return text;
}

const geminiUrl = (model, stream) => `https://generativelanguage.googleapis.com/v1beta/models/${model}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`;
const geminiHeaders = () => ({ 'x-goog-api-key': key('gemini') });
function geminiBody(system, messages, { json = false, maxTokens = 16000 } = {}) {
  return {
    systemInstruction: { parts: [{ text: system }] },
    contents: messages.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
    generationConfig: { maxOutputTokens: maxTokens, ...(json ? { responseMimeType: 'application/json' } : {}) },
  };
}
const geminiText = j => (j.candidates?.[0]?.content?.parts || []).map(x => (x.thought ? '' : x.text || '')).join('');
function geminiCheck(j) {
  const reason = j.candidates?.[0]?.finishReason || '';
  if (j.promptFeedback?.blockReason || /SAFETY|PROHIBITED|BLOCKLIST|RECITATION/.test(reason)) throw refusal('gemini');
  if (reason === 'MAX_TOKENS' && !geminiText(j)) throw tooLong();
}

async function geminiAsk({ system, prompt, json, maxTokens }) {
  const r = await withModels('gemini', model => post(geminiUrl(model, false), geminiHeaders(), geminiBody(system, [{ role: 'user', content: prompt }], { json, maxTokens })));
  const j = await r.json();
  geminiCheck(j);
  return geminiText(j);
}

async function geminiChat(system, history, onText) {
  const r = await withModels('gemini', model => post(geminiUrl(model, true), geminiHeaders(), geminiBody(system, history)));
  let text = '';
  await readEvents(r, d => {
    geminiCheck(d);
    const t = geminiText(d);
    if (t) { text += t; onText(text); }
  });
  return text;
}

/* ================= one way in for the whole app ================= */
/** JSON from a reply that may be wrapped in ``` fences or have words around it. */
function parseJson(text) {
  const t = String(text || '').trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  try { return JSON.parse(t); } catch { /* look for the object inside */ }
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch { /* fall through */ } }
  throw new AiError('format', 'الرد غير مفهوم، حاول مرة أخرى');
}

/** One request. With a schema the answer comes back as parsed JSON. */
async function ask({ system, prompt, schema = null, effort = 'low', maxTokens = 16000 }) {
  const p = ready();
  if (p === 'claude') return claudeAsk({ system, prompt, schema, effort, maxTokens });
  // the other companies get the shape in words and answer in JSON mode
  const sys = schema ? `${system}\n\nReply with one JSON object only (no markdown), matching this JSON Schema:\n${JSON.stringify(schema)}` : system;
  const text = await (p === 'openai' ? openaiAsk : geminiAsk)({ system: sys, prompt, json: !!schema, maxTokens });
  return schema ? parseJson(text) : text;
}

/** Checks the saved key with a tiny request. */
export async function test() {
  await ask({ system: 'Reply with the single word OK.', prompt: 'ping', maxTokens: 2000 });
  return true;
}

/* ---------------- add words from any text ---------------- */
const WORDS_SCHEMA = {
  type: 'object',
  properties: {
    lesson: { type: 'string' },
    words: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          en: { type: 'string' },
          pos: { type: 'string' },
          ar: { type: 'array', items: { type: 'string' } },
          example: { type: 'string' },
          example_ar: { type: 'string' },
        },
        required: ['en', 'pos', 'ar', 'example', 'example_ar'],
        additionalProperties: false,
      },
    },
  },
  required: ['lesson', 'words'],
  additionalProperties: false,
};

const WORDS_SYSTEM = `You build entries for an English→Arabic vocabulary notebook used by an Arabic-speaking learner.
From the user's input, produce one entry per English word or phrase they want to learn:
- A list: take every item as given. Keep phrases such as "take off" together, fix obvious spelling mistakes, and use the dictionary form (lowercase unless it is a name or an acronym).
- Running text: choose the vocabulary worth learning, skip very common words (the, is, and, of…), at most 40 entries.
- An item written in Arabic: give the English word that matches it best.
For each entry:
- pos: the part of speech in Arabic (اسم، فعل، صفة، ظرف، حرف جر، عبارة، …).
- ar: 1 to 4 precise Arabic meanings in Modern Standard Arabic, most common first, each 1–3 words, no transliteration, no repeats.
- example: one natural, simple English sentence (8–14 words) using the entry in its most common meaning.
- example_ar: a faithful, complete Arabic translation of that sentence.
- lesson: if the user names a lesson (for example "lesson 3" or "الدرس 3"), its name as written; otherwise "".`;

/** [{ en, pos, ar[], example, example_ar }] + lesson name, in chunks of 40 list items. */
export async function extractWords(text, onProgress = () => {}) {
  const lines = String(text).split(/\n/).map(s => s.trim()).filter(Boolean);
  const isList = lines.length > 1 && lines.every(l => l.split(/\s+/).length <= 4);
  const chunks = [];
  if (isList) for (let i = 0; i < lines.length; i += 40) chunks.push(lines.slice(i, i + 40).join('\n'));
  else chunks.push(String(text).slice(0, 12000));
  const out = [];
  let lesson = '';
  for (let i = 0; i < chunks.length; i++) {
    onProgress(i / chunks.length);
    const r = await ask({ system: WORDS_SYSTEM, prompt: chunks[i], schema: WORDS_SCHEMA, effort: 'low' });
    lesson ||= r.lesson || '';
    out.push(...(Array.isArray(r.words) ? r.words : [])
      .filter(w => w && w.en && Array.isArray(w.ar) && w.ar.length)
      .map(w => ({ en: String(w.en), pos: String(w.pos || ''), ar: w.ar.map(String), example: String(w.example || ''), example_ar: String(w.example_ar || '') })));
  }
  onProgress(1);
  return { lesson, words: out };
}

/* ---------------- examples for one word ---------------- */
const EXAMPLES_SCHEMA = {
  type: 'object',
  properties: {
    note: { type: 'string' },
    examples: {
      type: 'array',
      items: {
        type: 'object',
        properties: { en: { type: 'string' }, ar: { type: 'string' } },
        required: ['en', 'ar'],
        additionalProperties: false,
      },
    },
  },
  required: ['note', 'examples'],
  additionalProperties: false,
};
const cleanExamples = list => (Array.isArray(list) ? list : []).filter(x => x && x.en).map(x => ({ en: String(x.en), ar: String(x.ar || '') }));

export async function wordExamples(word, meanings = []) {
  const r = await ask({
    system: `You help an Arabic-speaking learner understand an English word.
Write 3 example sentences: natural and simple (8–14 words), each showing one of the learner's saved Arabic meanings (most common first), each with a faithful, complete Arabic translation.
Also write "note": one or two short Arabic sentences on how the word is used (a common collocation or preposition, or a confusion to avoid).`,
    prompt: `Word: ${word}\nSaved meanings: ${meanings.join('، ') || '—'}`,
    schema: EXAMPLES_SCHEMA,
    effort: 'low',
  });
  return { note: String(r.note || ''), examples: cleanExamples(r.examples).slice(0, 4) };
}

/* ---------------- grammar ---------------- */
const GRAMMAR_FORMAT = `Format with only these marks: lines starting with "## " for short headings, lines starting with "- " for points, and **bold** for key terms. Write each English example on its own line, followed on the next line by its Arabic translation.`;

/** A new explanation of a topic (optionally built around the teacher's notes). */
export async function grammarExplain(title, notes = '') {
  return ask({
    system: `You are an English grammar teacher for Arabic-speaking school students.
Explain the requested topic in clear Modern Standard Arabic with English examples.
${GRAMMAR_FORMAT}
Cover: the use, the form (structure), signal words if any, common mistakes, then a "## أمثلة" section with 5 English examples.
Stay under 450 words.`,
    prompt: `Topic: ${title}${notes ? `\nTeacher's notes to include:\n${notes}` : ''}`,
    effort: 'medium',
  });
}

/**
 * Material the teacher added (typed, pasted, or read from a photo / PDF — may be messy, English and/or Arabic)
 * → the same material, organized, cleaned and explained in Arabic. Nothing of it is dropped.
 */
export async function grammarOrganize(title, material) {
  return ask({
    system: `You are an English grammar teacher for Arabic-speaking school students.
The teacher added the material below to the student's grammar notebook. It may be messy (copied from a PDF or read from a photo), in English and/or Arabic.
Rewrite it as one clean, well-organized lesson:
- Keep every rule, table and example it contains; fix reading mistakes and broken lines; do not invent rules it does not have (short clarifications are fine).
- Explanations in clear Modern Standard Arabic; English terms and examples stay in English.
- Use these sections when the material has them: "## الاستخدام"، "## التركيب"، "## الكلمات الدالة"، "## ملاحظات وأخطاء شائعة"، "## أمثلة".
- Every English example gets its Arabic translation on the next line.
${GRAMMAR_FORMAT}`,
    prompt: `Topic: ${title || '—'}\n\nMaterial:\n${String(material).slice(0, 14000)}`,
    effort: 'medium',
  });
}

/** New examples for the same rule, different from the ones already shown. */
export async function grammarExamples(title, body, have = [], count = 5) {
  const r = await ask({
    system: `You are an English grammar teacher for Arabic-speaking school students.
Write ${count} new example sentences for the grammar rule below: natural, simple, school-level (6–14 words), varied in subject and situation, each clearly showing the rule, each with a faithful, complete Arabic translation. Do not repeat the examples the student already has.
Also write "note": one short Arabic sentence pointing out what the examples show (or "" if nothing to add).`,
    prompt: `Rule: ${title}\n\nLesson:\n${String(body).slice(0, 6000)}\n\nExamples the student already has:\n${have.slice(-40).join('\n') || '—'}`,
    schema: EXAMPLES_SCHEMA,
    effort: 'low',
  });
  return { note: String(r.note || ''), examples: cleanExamples(r.examples).slice(0, count) };
}

/* ---------------- tutor chat ---------------- */
export async function chat(history, { words = [], onText = () => {} } = {}) {
  const p = ready();
  const vocab = words.slice(0, 400).map(w => `${w.en} = ${w.ar.slice(0, 2).join('، ')}`).join('\n');
  const system = `You are a friendly English tutor inside an English–Arabic dictionary app, talking with an Arabic-speaking learner.
Answer in clear Arabic unless the learner asks otherwise; write English words and sentences in English.
Keep answers short and practical, with examples. When you give English sentences, add their Arabic translation.
${vocab ? `The learner's saved words (use them in examples and quizzes when helpful):\n${vocab}` : ''}`;
  if (p === 'claude') return claudeChat(system, history, onText);
  return (p === 'openai' ? openaiChat : geminiChat)(system, history, onText);
}
