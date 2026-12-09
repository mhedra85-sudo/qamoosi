import * as db from './db.js';
import { uid, normEn, normAny, cleanWord, collator, lessonCollator } from './util.js';

export const state = { words: [], lessons: [], grammar: [], quizzes: [] };

const listeners = new Set();
export function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function emit(type) { listeners.forEach(fn => { try { fn({ type }); } catch (e) { console.error(e); } }); }

// Sharing with the group. Every local change is saved together with its entry in the send queue, in ONE
// transaction (db.batch): if the app stops in the middle, either both are kept or neither — a change is never
// saved without being queued, and a deleted record can't come back because its deletion was never sent.
let queueHook = null;    // (kind, id, deleted) => send-queue record, or null when the device shares nothing
let changeHook = null;   // told after a change is saved, so the sync can send it soon
export function onQueue(fn) { queueHook = fn; }
export function onLocalChange(fn) { changeHook = fn; }
const queued = (kind, id, deleted = false) => { try { return queueHook?.(kind, id, deleted) || null; } catch (e) { console.error(e); return null; } };
/** Writes records + their send-queue entries atomically. changes: [[kind, id, deleted?], …] */
async function commit(ops, changes = []) {
  const out = changes.filter(Boolean).map(([k, id, del]) => queued(k, id, !!del)).filter(Boolean).map(e => ({ store: 'outbox', put: e }));
  await db.batch([...ops, ...out]);
  if (changes.length) { try { changeHook?.(); } catch (e) { console.error(e); } }
}
const stamp = r => r?.updatedAt || r?.createdAt || 0;
// An edit is always newer than the version it replaces, even when that version came from a device whose
// clock runs fast (otherwise a future time would block every later edit).
const next = r => Math.max(Date.now(), stamp(r) + 1);
// word fields that are shared with the group (stats, picture and recording info stay on each device)
const SHARED_WORD_FIELDS = ['examples', 'note', 'sentence'];

const sortWords = () => state.words.sort((a, b) => collator.compare(a.en, b.en) || a.createdAt - b.createdAt);
const sortLessons = () => state.lessons.sort((a, b) => lessonCollator.compare(a.name, b.name) || a.createdAt - b.createdAt);

const sortGrammar = () => state.grammar.sort((a, b) => lessonCollator.compare(a.title, b.title) || a.createdAt - b.createdAt);
const sortQuizzes = () => state.quizzes.sort((a, b) => b.at - a.at);

export async function load() {
  await db.init();
  const [words, lessons, grammar, quizzes] = await Promise.all([db.getAll('words'), db.getAll('lessons'), db.getAll('grammar'), db.getAll('quizzes')]);
  state.words = words.filter(w => w && w.en && Array.isArray(w.ar));
  state.lessons = lessons.filter(l => l && l.name);
  state.grammar = grammar.filter(g => g && g.title);
  state.quizzes = quizzes.filter(q => q && q.total);
  sortQuizzes();
  sortWords();
  sortLessons();
  sortGrammar();
}

/** Extra data kept on a word (examples, picture, quiz stats…); no re-render. */
export async function patchWord(id, patch) {
  const w = getWord(id);
  if (!w) return null;
  const shared = Object.keys(patch).some(k => SHARED_WORD_FIELDS.includes(k));
  Object.assign(w, patch, shared ? { updatedAt: next(w) } : {});
  try { await commit([{ store: 'words', put: w }], shared ? [['word', id]] : []); } catch (e) { console.warn(e); }
  return w;
}

/* ---------- grammar topics ---------- */
export const getTopic = id => state.grammar.find(g => g.id === id);

export async function saveTopic({ id = null, title, body = '', lessonId = '', files = [] }) {
  title = cleanWord(title);
  if (!title) throw new Error('title required');
  const now = Date.now();
  const base = id ? getTopic(id) : null;
  const topic = base
    ? { ...base, title, body, lessonId, files, updatedAt: next(base) }
    : { id: uid('g'), title, body, lessonId, files, createdAt: now, updatedAt: now };
  await commit([{ store: 'grammar', put: topic }], [['grammar', topic.id]]);
  state.grammar = state.grammar.filter(g => g.id !== topic.id);
  state.grammar.push(topic);
  sortGrammar();
  emit('grammar');
  return topic;
}

/** Changes some fields of a topic (e.g. its extra examples); shared with the group like any edit. */
export async function patchTopic(id, fields) {
  const t = getTopic(id);
  if (!t) return null;
  const topic = { ...t, ...fields, updatedAt: next(t) };
  await commit([{ store: 'grammar', put: topic }], [['grammar', id]]);
  state.grammar = state.grammar.map(g => (g.id === id ? topic : g));
  emit('grammar');
  return topic;
}

export async function deleteTopic(id) {
  const t = getTopic(id);
  if (!t) return;
  // a file belongs to one topic only (its id is made for it), so it goes with the topic
  await commit([...(t.files || []).map(f => ({ store: 'media', del: f.id })), { store: 'grammar', del: id }], [['grammar', id, true]]);
  state.grammar = state.grammar.filter(g => g.id !== id);
  emit('grammar');
}

/* ---------- quiz results (shared with the group so a supervisor can follow progress) ---------- */
export async function addQuiz(result) {
  const now = Date.now();
  const q = { id: uid('q'), at: now, ...result, updatedAt: now };
  await commit([{ store: 'quizzes', put: q }], [['quiz', q.id]]);
  state.quizzes.push(q);
  sortQuizzes();
  emit('quiz');
  return q;
}

/* ---------- files and pictures ---------- */
export async function putMedia(id, blob, meta = {}) { await db.put('media', { id, blob, ...meta, at: Date.now() }); }
export async function getMedia(id) { try { return await db.get('media', id); } catch { return undefined; } }
export const removeMedia = ids => db.removeMany('media', ids);

export const getWord = id => state.words.find(w => w.id === id);
export const getLesson = id => (id ? state.lessons.find(l => l.id === id) : undefined);
export const lessonName = id => getLesson(id)?.name || '';
/** Lesson id of a word, or '' when it has none (or its lesson was removed). */
export const lessonKey = w => (w.lessonId && getLesson(w.lessonId) ? w.lessonId : '');
export function findByEn(en) {
  const k = normEn(en);
  return k ? state.words.find(w => normEn(w.en) === k) : undefined;
}

export function uniqMeanings(list) {
  const seen = new Set();
  const out = [];
  for (const m of list || []) {
    const t = cleanWord(m);
    const k = normAny(t);
    if (t && !seen.has(k)) { seen.add(k); out.push(t); }
  }
  return out;
}

/**
 * Creates or updates a word. `id` targets an existing entry; `replaceId` is an entry
 * that should disappear because it was merged into the target.
 */
export async function saveWord({ id = null, en, ar, lessonId = '', replaceId = null }) {
  en = cleanWord(en);
  ar = uniqMeanings(ar);
  if (!en || !ar.length) throw new Error('invalid word');
  const now = Date.now();
  let base = id ? getWord(id) : null;
  const dup = findByEn(en);
  if (dup && (!base || dup.id !== base.id)) {
    if (base) replaceId = replaceId || base.id;
    ar = uniqMeanings([...dup.ar, ...ar]);
    base = dup;
  }
  const word = base
    ? { ...base, en, ar, lessonId: lessonId || '', updatedAt: next(base) }
    : { id: uid('w'), en, ar, lessonId: lessonId || '', createdAt: now, updatedAt: now };
  if (base && normEn(base.en) !== normEn(en)) { delete word.sentence; delete word.rec; delete word.ipa; }
  const gone = replaceId && replaceId !== word.id ? replaceId : null;
  await commit([{ store: 'words', put: word }, gone && { store: 'words', del: gone }], [['word', word.id], gone && ['word', gone, true]]);
  state.words = state.words.filter(w => w.id !== word.id && w.id !== replaceId);
  state.words.push(word);
  sortWords();
  emit('words');
  return word;
}

export async function deleteWords(ids) {
  if (!ids.length) return;
  await commit(ids.map(id => ({ store: 'words', del: id })), ids.map(id => ['word', id, true]));
  const set = new Set(ids);
  state.words = state.words.filter(w => !set.has(w.id));
  emit('words');
}

export async function moveWords(ids, lessonId) {
  const set = new Set(ids);
  const moved = state.words.filter(w => set.has(w.id)).map(w => ({ ...w, lessonId: lessonId || '', updatedAt: next(w) }));
  await commit(moved.map(w => ({ store: 'words', put: w })), moved.map(w => ['word', w.id]));
  const map = new Map(moved.map(w => [w.id, w]));
  state.words = state.words.map(w => map.get(w.id) || w);
  emit('words');
}

export async function setSentence(id, sentence) {
  const w = getWord(id);
  if (!w) return;
  w.sentence = sentence;
  try { await db.put('words', w); } catch (e) { console.warn(e); }
}

/* ---------- changes from other devices ---------- */
const DEVICE_ONLY = ['stats', 'img', 'rec'];

/** The shared form of a record, as sent to the group. */
export function sharedRecord(kind, id) {
  if (kind === 'word') {
    const w = getWord(id);
    if (!w) return null;
    const out = { ...w };
    DEVICE_ONLY.forEach(k => delete out[k]);
    return out;
  }
  if (kind === 'lesson') return getLesson(id) || null;
  if (kind === 'grammar') return getTopic(id) || null;
  if (kind === 'quiz') return state.quizzes.find(q => q.id === id) || null;
  return null;
}
export const localStamp = (kind, id) => stamp(kind === 'word' ? getWord(id) : kind === 'lesson' ? getLesson(id)
  : kind === 'quiz' ? state.quizzes.find(q => q.id === id) : getTopic(id));

/**
 * rows: [{ kind, id, data, deleted, updated_at }] from the group. Newest edit wins.
 * Returns ids that must be sent back (local data was newer, or two devices added the same word).
 */
export async function applyRemote(rows) {
  const resend = [];
  const kinds = new Set();
  for (const r of rows) {
    const t = Number(r.updated_at) || 0;
    if (localStamp(r.kind, r.id) > t) { resend.push([r.kind, r.id]); continue; }
    kinds.add(r.kind);
    if (r.kind === 'word') {
      const local = getWord(r.id);
      if (r.deleted) {
        if (local) { await db.removeMany('words', [r.id]); state.words = state.words.filter(w => w.id !== r.id); }
        continue;
      }
      const w = { ...r.data, id: r.id, updatedAt: t };
      DEVICE_ONLY.forEach(k => { if (local?.[k] !== undefined) w[k] = local[k]; else delete w[k]; });
      // the same English word added on two devices: keep one entry with all meanings
      const twin = state.words.find(x => x.id !== r.id && normEn(x.en) === normEn(w.en));
      if (twin) {
        w.ar = uniqMeanings([...(w.ar || []), ...twin.ar]);
        w.updatedAt = Math.max(t, stamp(twin)) + 1;
        await db.removeMany('words', [twin.id]);
        state.words = state.words.filter(x => x.id !== twin.id);
        resend.push(['word', twin.id, true], ['word', r.id]);
      }
      await db.put('words', w);
      state.words = state.words.filter(x => x.id !== r.id);
      state.words.push(w);
    } else if (r.kind === 'lesson') {
      if (r.deleted) { await db.removeMany('lessons', [r.id]); state.lessons = state.lessons.filter(l => l.id !== r.id); continue; }
      const l = { ...r.data, id: r.id, updatedAt: t };
      await db.put('lessons', l);
      state.lessons = state.lessons.filter(x => x.id !== r.id);
      state.lessons.push(l);
    } else if (r.kind === 'quiz') {
      if (r.deleted) { await db.removeMany('quizzes', [r.id]); state.quizzes = state.quizzes.filter(q => q.id !== r.id); continue; }
      const q = { ...r.data, id: r.id, updatedAt: t };
      await db.put('quizzes', q);
      state.quizzes = state.quizzes.filter(x => x.id !== r.id);
      state.quizzes.push(q);
    } else if (r.kind === 'grammar') {
      if (r.deleted) {
        const old = getTopic(r.id);
        if (old) { await db.removeMany('media', (old.files || []).map(f => f.id)); await db.removeMany('grammar', [r.id]); }
        state.grammar = state.grammar.filter(g => g.id !== r.id);
        continue;
      }
      const g = { ...r.data, id: r.id, updatedAt: t };
      await db.put('grammar', g);
      state.grammar = state.grammar.filter(x => x.id !== r.id);
      state.grammar.push(g);
    }
  }
  if (kinds.has('word')) sortWords();
  if (kinds.has('lesson')) sortLessons();
  if (kinds.has('grammar')) sortGrammar();
  if (kinds.has('quiz')) sortQuizzes();
  if (kinds.size) emit('remote');
  return resend;
}

/** Where a word's human recordings are ({ us, uk, at }) and its phonetic spelling. */
export async function setRecInfo(id, rec, ipa) {
  const w = getWord(id);
  if (!w) return;
  w.rec = rec;
  if (ipa) w.ipa = ipa;
  try { await db.put('words', w); } catch (e) { console.warn(e); }
}

/** The next lesson number: after «1» and «2» comes «3». Lessons with other names are not counted. */
export function nextLessonName() {
  let max = 0;
  for (const l of state.lessons) {
    const name = String(l.name).trim().replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d));
    const m = name.match(/^(?:(?:الدرس|درس|lesson|unit)\s*)?(\d{1,4})$/i);
    if (m) max = Math.max(max, +m[1]);
  }
  return String(max + 1);
}

export async function addLesson(name) {
  name = cleanWord(name);
  if (!name) return null;
  const ex = state.lessons.find(l => normAny(l.name) === normAny(name));
  if (ex) return ex;
  const now = Date.now();
  const lesson = { id: uid('l'), name, createdAt: now, updatedAt: now };
  await commit([{ store: 'lessons', put: lesson }], [['lesson', lesson.id]]);
  state.lessons.push(lesson);
  sortLessons();
  emit('lessons');
  return lesson;
}

export async function renameLesson(id, name) {
  name = cleanWord(name);
  const l = getLesson(id);
  if (!l || !name) return;
  const n = { ...l, name, updatedAt: next(l) };
  await commit([{ store: 'lessons', put: n }], [['lesson', id]]);
  state.lessons = state.lessons.map(x => (x.id === id ? n : x));
  sortLessons();
  emit('lessons');
}

export async function deleteLesson(id, withWords = false) {
  const affected = state.words.filter(w => w.lessonId === id);
  const freed = withWords ? [] : affected.map(w => ({ ...w, lessonId: '', updatedAt: next(w) }));
  await commit([
    ...(withWords ? affected.map(w => ({ store: 'words', del: w.id })) : freed.map(w => ({ store: 'words', put: w }))),
    { store: 'lessons', del: id },
  ], [...affected.map(w => ['word', w.id, withWords]), ['lesson', id, true]]);
  if (withWords) state.words = state.words.filter(w => w.lessonId !== id);
  else { const map = new Map(freed.map(w => [w.id, w])); state.words = state.words.map(w => map.get(w.id) || w); }
  state.lessons = state.lessons.filter(l => l.id !== id);
  emit('lessons');
}

/* ---------- backups (js/backup.js plans, this writes) ---------- */
/** The time to stamp on a new version of a record (always after the version it replaces). */
export const nextStamp = r => next(r);

/**
 * Writes a planned backup import — words, lessons, topics, results and attached files — in ONE transaction,
 * with their send-queue entries. If anything fails, nothing is written and the error is thrown.
 */
export async function applyImport({ words = [], lessons = [], grammar = [], quizzes = [], files = [] }) {
  const ops = [
    ...lessons.map(r => ({ store: 'lessons', put: r })),
    ...words.map(r => ({ store: 'words', put: r })),
    ...grammar.map(r => ({ store: 'grammar', put: r })),
    ...quizzes.map(r => ({ store: 'quizzes', put: r })),
    ...files.map(f => ({ store: 'media', put: { id: f.id, blob: f.blob, name: f.name, type: f.type, at: Date.now() } })),
  ];
  const changes = [
    ...lessons.map(r => ['lesson', r.id]), ...words.map(r => ['word', r.id]),
    ...grammar.map(r => ['grammar', r.id]), ...quizzes.map(r => ['quiz', r.id]),
  ];
  await commit(ops, changes);
  const put = (list, recs) => { const ids = new Set(recs.map(r => r.id)); return [...list.filter(x => !ids.has(x.id)), ...recs]; };
  state.lessons = put(state.lessons, lessons);
  state.words = put(state.words, words);
  state.grammar = put(state.grammar, grammar);
  state.quizzes = put(state.quizzes, quizzes);
  sortLessons(); sortWords(); sortGrammar(); sortQuizzes();
  emit('lessons');
  emit('grammar');
}
