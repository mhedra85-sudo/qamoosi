// Smart features powered by Claude (Anthropic API) with the user's own API key, kept only on this device.
import { lsGet, lsSet, isOnline } from './util.js';

const SDK = new URL('../vendor/anthropic/sdk.mjs', import.meta.url).href;
const MODEL = 'claude-opus-5-5';
const KEY = 'q:aiKey';

export class AiError extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }
}

export const hasKey = () => !!lsGet(KEY, '');
export function setKey(k) { lsSet(KEY, String(k || '').trim()); client = null; }
export function clearKey() { try { localStorage.removeItem(KEY); } catch { /* ignore */ } client = null; }

let lib = null;
let client = null;
async function getClient() {
  if (!hasKey()) throw new AiError('key', 'أضف مفتاح Claude أولاً');
  if (!isOnline()) throw new AiError('offline', 'غير متصل');
  lib ||= (await import(SDK)).default;
  // the key belongs to the user and stays in this browser; requests go straight to Anthropic
  client ||= new lib({ apiKey: lsGet(KEY, ''), dangerouslyAllowBrowser: true, maxRetries: 2 });
  return client;
}

function friendly(e) {
  if (e instanceof AiError || !lib) return e;
  if (e instanceof lib.AuthenticationError || e instanceof lib.PermissionDeniedError) return new AiError('key', 'مفتاح Claude غير صحيح');
  if (e instanceof lib.RateLimitError) return new AiError('rate', 'ضغط كبير، حاول بعد قليل');
  if (e instanceof lib.APIConnectionError) return new AiError('offline', 'غير متصل');
  if (e instanceof lib.BadRequestError) return new AiError('request', 'تعذر الطلب: ' + (e.error?.error?.message || e.message));
  if (e instanceof lib.APIError) return new AiError('api', 'تعذر الاتصال بـ Claude');
  return e;
}

const textOf = msg => msg.content.filter(b => b.type === 'text').map(b => b.text).join('');

/** One request. With a schema the answer comes back as parsed JSON. */
async function ask({ system, prompt, schema = null, effort = 'low', maxTokens = 16000 }) {
  const c = await getClient();
  try {
    const msg = await c.beta.messages.create({
      model: MODEL,
      max_tokens: maxTokens,
      system,
      messages: [{ role: 'user', content: prompt }],
      output_config: { effort, ...(schema ? { format: { type: 'json_schema', schema } } : {}) },
      // if a request is declined by a safety check, the API retries it on a fallback model
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    if (msg.stop_reason === 'refusal') throw new AiError('refusal', 'Claude لم يستطع تنفيذ الطلب');
    if (msg.stop_reason === 'max_tokens') throw new AiError('length', 'الطلب طويل جداً، قسّمه');
    const text = textOf(msg);
    return schema ? JSON.parse(text) : text;
  } catch (e) {
    throw friendly(e);
  }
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
    out.push(...(r.words || []));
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

export async function wordExamples(word, meanings = []) {
  const r = await ask({
    system: `You help an Arabic-speaking learner understand an English word.
Write 3 example sentences: natural and simple (8–14 words), each showing one of the learner's saved Arabic meanings (most common first), each with a faithful, complete Arabic translation.
Also write "note": one or two short Arabic sentences on how the word is used (a common collocation or preposition, or a confusion to avoid).`,
    prompt: `Word: ${word}\nSaved meanings: ${meanings.join('، ') || '—'}`,
    schema: EXAMPLES_SCHEMA,
    effort: 'low',
  });
  return { note: r.note || '', examples: (r.examples || []).filter(x => x.en).slice(0, 4) };
}

/* ---------------- grammar ---------------- */
export async function grammarExplain(title, notes = '') {
  return ask({
    system: `You are an English grammar teacher for Arabic-speaking school students.
Explain the requested topic in clear Modern Standard Arabic with English examples.
Format with only these marks: lines starting with "## " for short headings, lines starting with "- " for points, and **bold** for key terms.
Cover: the use, the form (structure), signal words if any, common mistakes, then a "## أمثلة" section with 5 English examples, each followed on the next line by its Arabic translation.
Stay under 450 words.`,
    prompt: `Topic: ${title}${notes ? `\nTeacher's notes to include:\n${notes}` : ''}`,
    effort: 'medium',
  });
}

/* ---------------- tutor chat ---------------- */
export async function chat(history, { words = [], onText = () => {} } = {}) {
  const c = await getClient();
  const vocab = words.slice(0, 400).map(w => `${w.en} = ${w.ar.slice(0, 2).join('، ')}`).join('\n');
  try {
    const stream = c.beta.messages.stream({
      model: MODEL,
      max_tokens: 16000,
      system: `You are «قاموسي», a friendly English tutor inside an English–Arabic dictionary app, talking with an Arabic-speaking learner.
Answer in clear Arabic unless the learner asks otherwise; write English words and sentences in English.
Keep answers short and practical, with examples. When you give English sentences, add their Arabic translation.
${vocab ? `The learner's saved words (use them in examples and quizzes when helpful):\n${vocab}` : ''}`,
      messages: history,
      output_config: { effort: 'low' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    stream.on('text', (_, snapshot) => onText(snapshot));
    const msg = await stream.finalMessage();
    if (msg.stop_reason === 'refusal') throw new AiError('refusal', 'Claude لم يستطع تنفيذ الطلب');
    return textOf(msg);
  } catch (e) {
    throw friendly(e);
  }
}
