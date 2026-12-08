import * as db from './db.js';
import { uid, normEn, normAny, cleanWord, collator, lessonCollator } from './util.js';

export const state = { words: [], lessons: [], grammar: [], quizzes: [] };

const listeners = new Set();
export function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function emit(type) { listeners.forEach(fn => { try { fn({ type }); } catch (e) { console.error(e); } }); }

// Sync hook: told about every local change (kind: 'word' | 'lesson' | 'grammar') so it can be shared.
let changeHook = null;
export function onLocalChange(fn) { changeHook = fn; }
function changed(kind, id, deleted = false) { try { changeHook?.(kind, id, deleted); } catch (e) { console.error(e); } }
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
  Object.assign(w, patch, shared ? { updatedAt: Date.now() } : {});
  try { await db.put('words', w); } catch (e) { console.warn(e); }
  if (shared) changed('word', id);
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
    ? { ...base, title, body, lessonId, files, updatedAt: now }
    : { id: uid('g'), title, body, lessonId, files, createdAt: now, updatedAt: now };
  await db.put('grammar', topic);
  state.grammar = state.grammar.filter(g => g.id !== topic.id);
  state.grammar.push(topic);
  sortGrammar();
  emit('grammar');
  changed('grammar', topic.id);
  return topic;
}

/** Changes some fields of a topic (e.g. its extra examples); shared with the group like any edit. */
export async function patchTopic(id, fields) {
  const t = getTopic(id);
  if (!t) return null;
  const topic = { ...t, ...fields, updatedAt: Date.now() };
  await db.put('grammar', topic);
  state.grammar = state.grammar.map(g => (g.id === id ? topic : g));
  emit('grammar');
  changed('grammar', id);
  return topic;
}

export async function deleteTopic(id) {
  const t = getTopic(id);
  if (!t) return;
  await db.removeMany('media', (t.files || []).map(f => f.id));
  await db.removeMany('grammar', [id]);
  state.grammar = state.grammar.filter(g => g.id !== id);
  emit('grammar');
  changed('grammar', id, true);
}

/* ---------- quiz results (shared with the group so a supervisor can follow progress) ---------- */
export async function addQuiz(result) {
  const now = Date.now();
  const q = { id: uid('q'), at: now, ...result, updatedAt: now };
  await db.put('quizzes', q);
  state.quizzes.push(q);
  sortQuizzes();
  emit('quiz');
  changed('quiz', q.id);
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
    ? { ...base, en, ar, lessonId: lessonId || '', updatedAt: now }
    : { id: uid('w'), en, ar, lessonId: lessonId || '', createdAt: now, updatedAt: now };
  if (base && normEn(base.en) !== normEn(en)) { delete word.sentence; delete word.rec; delete word.ipa; }
  await db.put('words', word);
  if (replaceId && replaceId !== word.id) await db.removeMany('words', [replaceId]);
  state.words = state.words.filter(w => w.id !== word.id && w.id !== replaceId);
  state.words.push(word);
  sortWords();
  emit('words');
  changed('word', word.id);
  if (replaceId && replaceId !== word.id) changed('word', replaceId, true);
  return word;
}

export async function deleteWords(ids) {
  await db.removeMany('words', ids);
  const set = new Set(ids);
  state.words = state.words.filter(w => !set.has(w.id));
  emit('words');
  ids.forEach(id => changed('word', id, true));
}

export async function moveWords(ids, lessonId) {
  const set = new Set(ids);
  const now = Date.now();
  const changed = [];
  state.words = state.words.map(w => {
    if (!set.has(w.id)) return w;
    const n = { ...w, lessonId: lessonId || '', updatedAt: now };
    changed.push(n);
    return n;
  });
  await db.putMany('words', changed);
  emit('words');
  changed.forEach(w => changedWord(w.id));
}
const changedWord = id => changed('word', id);

export async function setSentence(id, sentence) {
  const w = getWord(id);
  if (!w) return;
  w.sentence = sentence;
  try { await db.put('words', w); } catch (e) { console.warn(e); }
}

/* ---------- changes from other devices ---------- */
const DEVICE_ONLY = ['stats', 'img', 'rec'];
const stamp = r => r?.updatedAt || r?.createdAt || 0;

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
  const lesson = { id: uid('l'), name, createdAt: Date.now(), updatedAt: Date.now() };
  await db.put('lessons', lesson);
  state.lessons.push(lesson);
  sortLessons();
  emit('lessons');
  changed('lesson', lesson.id);
  return lesson;
}

export async function renameLesson(id, name) {
  name = cleanWord(name);
  const l = getLesson(id);
  if (!l || !name) return;
  const n = { ...l, name, updatedAt: Date.now() };
  await db.put('lessons', n);
  state.lessons = state.lessons.map(x => (x.id === id ? n : x));
  sortLessons();
  emit('lessons');
  changed('lesson', id);
}

export async function deleteLesson(id, withWords = false) {
  const affected = state.words.filter(w => w.lessonId === id);
  if (withWords) {
    await db.removeMany('words', affected.map(w => w.id));
    state.words = state.words.filter(w => w.lessonId !== id);
  } else {
    const now = Date.now();
    const changed = affected.map(w => ({ ...w, lessonId: '', updatedAt: now }));
    await db.putMany('words', changed);
    const map = new Map(changed.map(w => [w.id, w]));
    state.words = state.words.map(w => map.get(w.id) || w);
  }
  await db.removeMany('lessons', [id]);
  state.lessons = state.lessons.filter(l => l.id !== id);
  emit('lessons');
  affected.forEach(w => changed('word', w.id, withWords));
  changed('lesson', id, true);
}

const blobToDataUrl = blob => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result);
  r.onerror = () => reject(r.error);
  r.readAsDataURL(blob);
});

/** Everything the user made, grammar attachments included (pictures and recordings can be fetched again). */
export async function exportData() {
  const media = [];
  for (const t of state.grammar) {
    for (const f of t.files || []) {
      const m = await getMedia(f.id);
      if (m?.blob) media.push({ id: f.id, name: f.name, type: f.type, data: await blobToDataUrl(m.blob) });
    }
  }
  return {
    app: 'qamoosi',
    version: 2,
    exportedAt: new Date().toISOString(),
    lessons: state.lessons,
    words: state.words,
    grammar: state.grammar,
    quizzes: state.quizzes,
    media,
  };
}

async function importGrammar(data) {
  let n = 0;
  for (const t of data.grammar || []) {
    if (!t || !t.title || getTopic(t.id)) continue;
    await db.put('grammar', t);
    state.grammar.push(t);
    changeHook?.('grammar', t.id, false);
    n++;
  }
  for (const m of data.media || []) {
    try { await putMedia(m.id, await (await fetch(m.data)).blob(), { name: m.name, type: m.type }); } catch { /* skip */ }
  }
  sortGrammar();
  return n;
}

export async function importData(data) {
  if (!data || !Array.isArray(data.words)) throw new Error('bad backup');
  const now = Date.now();
  const lessonMap = new Map();
  const newLessons = [];
  for (const l of data.lessons || []) {
    if (!l || !l.name) continue;
    const name = cleanWord(l.name);
    const ex = state.lessons.find(x => x.id === l.id)
      || state.lessons.find(x => normAny(x.name) === normAny(name))
      || newLessons.find(x => normAny(x.name) === normAny(name));
    if (ex) { lessonMap.set(l.id, ex.id); continue; }
    const nl = { id: l.id || uid('l'), name, createdAt: l.createdAt || now };
    newLessons.push(nl);
    lessonMap.set(l.id, nl.id);
  }
  const byKey = new Map(state.words.map(w => [normEn(w.en), w]));
  const changed = new Map();
  let added = 0;
  for (const w of data.words) {
    if (!w || !w.en || !Array.isArray(w.ar)) continue;
    const k = normEn(w.en);
    const lessonId = lessonMap.get(w.lessonId) || '';
    const ex = byKey.get(k);
    let n;
    if (ex) {
      n = { ...ex, ar: uniqMeanings([...ex.ar, ...w.ar]), lessonId: ex.lessonId || lessonId, updatedAt: now };
    } else {
      n = { id: uid('w'), en: cleanWord(w.en), ar: uniqMeanings(w.ar), lessonId, createdAt: w.createdAt || now, updatedAt: now };
      if (w.sentence) n.sentence = String(w.sentence);
      if (!n.ar.length) continue;
      added++;
    }
    byKey.set(k, n);
    changed.set(n.id, n);
  }
  await db.putMany('lessons', newLessons);
  await db.putMany('words', [...changed.values()]);
  state.lessons.push(...newLessons);
  state.words = [...byKey.values()];
  sortLessons();
  sortWords();
  emit('lessons');
  newLessons.forEach(l => changeHook?.('lesson', l.id, false));
  for (const id of changed.keys()) changeHook?.('word', id, false);
  for (const q of data.quizzes || []) {
    if (!q || !q.id || state.quizzes.some(x => x.id === q.id)) continue;
    await db.put('quizzes', q);
    state.quizzes.push(q);
    changeHook?.('quiz', q.id, false);
  }
  sortQuizzes();
  const topics = await importGrammar(data);
  if (topics) emit('grammar');
  return { added, updated: changed.size - added, topics };
}
