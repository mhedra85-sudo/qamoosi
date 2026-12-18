// Backups: one JSON file with everything the user made — words (meanings, examples, note, sentence, learning
// stats), lessons, grammar topics (with extra examples and attached files), quiz results, and how they link.
//
// Restoring is done in three steps, and nothing is written before the last one:
//   1. validateBackup: the whole file is checked (types, lengths, sizes, links); bad records are set aside and
//      counted, a broken file is refused. Attached files are accepted only as embedded data (no web addresses).
//   2. planImport: decides record by record what to add / update, in one of two modes:
//        'restore' — the backup's version wins for records that exist on both sides,
//        'merge'   — both are kept: meanings, examples, files and extra examples are combined, local text wins.
//      Nothing is ever deleted: local records that are not in the backup stay as they are.
//   3. store.applyImport writes everything in ONE transaction: all of it, or (on any error) none of it.
// Settings and AI keys are never part of a backup.
import * as store from './store.js';
import { uid, normEn, normAny, cleanWord } from './util.js';

export const FORMAT = 3;          // 1, 2: versions 1.0–1.1 (restore keeps working); 3: since 1.2
const MAX = {
  id: 80, en: 800, meaning: 800, meanings: 30, name: 160, title: 200, body: 200000, note: 4000, sentence: 600,
  exText: 800, examples: 30, extra: 300, quizItems: 500, by: 80, fileName: 200, fileType: 100, files: 50,
  fileBytes: 25 * 1024 * 1024, totalBytes: 400 * 1024 * 1024,
};
const FILE_TYPES = /^(image\/(png|jpe?g|gif|webp|bmp)|application\/pdf|text\/plain|application\/(msword|vnd\.openxmlformats-officedocument\.[\w.-]+|vnd\.ms-[\w.-]+|octet-stream))$/i;
const OLDEST = Date.parse('2000-01-01');

export class BackupError extends Error { constructor(message){ super(message); this.name='BackupError'; } }

/* ---------------- export ---------------- */
const blobToDataUrl = blob => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result);
  r.onerror = () => reject(r.error);
  r.readAsDataURL(blob);
});

/** Everything the user made. Device caches (picture / recording lookups) are left out: they are fetched again. */
export async function exportBackup() {
  const s = store.state;
  const media = [];
  for (const t of s.grammar) {
    for (const f of t.files || []) {
      const m = await store.getMedia(f.id);
      if (m?.blob) media.push({ id: f.id, name: f.name, type: f.type || m.blob.type || '', size: m.blob.size, data: await blobToDataUrl(m.blob) });
    }
  }
  const words = s.words.map(w => { const o = { ...w }; delete o.img; delete o.rec; return o; });
  return {
    app: 'qamoosi',
    format: FORMAT,
    exportedAt: new Date().toISOString(),
    counts: { words: words.length, lessons: s.lessons.length, grammar: s.grammar.length, quizzes: s.quizzes.length, files: media.length },
    lessons: s.lessons, words, grammar: s.grammar, quizzes: s.quizzes, media,
  };
}

/* ---------------- validation ---------------- */
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const str = (v, max, { required = false } = {}) => {
  if (v === undefined || v === null || v === '') { if (required) throw new Error('missing'); return ''; }
  if (typeof v !== 'string' && typeof v !== 'number') throw new Error('not text');
  const t = String(v).trim();
  if (t.length > max) throw new Error('too long');
  if (required && !t) throw new Error('missing');
  return t;
};
const idOf = v => { const t = str(v, MAX.id); if (t && !/^[\w.:-]+$/.test(t)) throw new Error('bad id'); return t; };
const time = (v, fallback) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < OLDEST) return fallback;
  return Math.min(n, Date.now() + 864e5);   // a time in the future is brought back to (about) now
};
const count = v => { const n = Number(v); if (!Number.isInteger(n) || n < 0 || n > 1e6) throw new Error('bad number'); return n; };
const list = (v, max) => { if (v === undefined || v === null) return []; if (!Array.isArray(v)) throw new Error('not a list'); if (v.length > max) throw new Error('too many'); return v; };
const pairs = (v, max) => list(v, max).filter(isObj).map(x => ({ en: str(x.en, MAX.exText), ar: str(x.ar, MAX.exText) })).filter(x => x.en);

function cleanWordRec(w, now) {
  if (!isObj(w)) throw new Error('not a word');
  const ar = list(w.ar, MAX.meanings).map(m => str(m, MAX.meaning)).filter(Boolean);
  const out = {
    id: idOf(w.id), en: cleanWord(str(w.en, MAX.en, { required: true })), ar,
    lessonId: idOf(w.lessonId), createdAt: time(w.createdAt, now), updatedAt: time(w.updatedAt, now),
  };
  if (!ar.length && (!Array.isArray(w.ar) || w.ar.length)) throw new Error('no meaning');
  const ex = pairs(w.examples, MAX.examples);
  if (ex.length) out.examples = ex;
  const note = str(w.note, MAX.note);
  if (note) out.note = note;
  const sentence = str(w.sentence, MAX.sentence);
  if (sentence) out.sentence = sentence;
  const ipa = str(w.ipa, 120);
  if (ipa) out.ipa = ipa;
  if (isObj(w.stats)) out.stats = { c: count(w.stats.c || 0), w: count(w.stats.w || 0) };
  return out;
}

function cleanLessonRec(l, now) {
  if (!isObj(l)) throw new Error('not a lesson');
  return { id: idOf(l.id), name: cleanWord(str(l.name, MAX.name, { required: true })), createdAt: time(l.createdAt, now), updatedAt: time(l.updatedAt, now) };
}

function cleanTopicRec(t, now) {
  if (!isObj(t)) throw new Error('not a topic');
  const files = list(t.files, MAX.files).filter(isObj).map(f => ({ id: idOf(f.id), name: str(f.name, MAX.fileName) || 'file', type: str(f.type, MAX.fileType) })).filter(f => f.id);
  const out = {
    id: idOf(t.id), title: cleanWord(str(t.title, MAX.title, { required: true })), body: str(t.body, MAX.body),
    lessonId: idOf(t.lessonId), files, createdAt: time(t.createdAt, now), updatedAt: time(t.updatedAt, now),
  };
  const extra = pairs(t.extra, MAX.extra);
  if (extra.length) out.extra = extra;
  return out;
}

function cleanQuizRec(q, now) {
  if (!isObj(q)) throw new Error('not a result');
  const total = count(q.total);
  const score = count(q.score);
  if (!total || score > total) throw new Error('bad score');
  return {
    id: idOf(q.id) || uid('q'), at: time(q.at, now), score, total,
    type: str(q.type, 20), title: str(q.title, MAX.title), by: str(q.by, MAX.by),
    wrong: pairs(q.wrong, MAX.quizItems), updatedAt: time(q.updatedAt ?? q.at, now),
  };
}

/** Embedded file → Blob. Only "data:<type>;base64,…" of an allowed type and size; never a web address. */
function decodeFile(m) {
  const match = /^data:([\w.+-]+\/[\w.+-]+)?(;[\w=.+-]+)*;base64,([A-Za-z0-9+/=\s]+)$/.exec(String(m.data || ''));
  if (!match) throw new Error('not embedded data');
  const type = str(m.type, MAX.fileType) || match[1] || 'application/octet-stream';
  if (!FILE_TYPES.test(type)) throw new Error('file type');
  const b64 = match[3].replace(/\s+/g, '');
  if (b64.length * 0.75 > MAX.fileBytes + 4) throw new Error('file too big');
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type });
}

/**
 * Checks a whole backup before anything is written.
 * Returns { data: { words, lessons, grammar, quizzes, files: Map(id → { blob, name, type }) }, counts, skipped, format }.
 * Throws BackupError (with an Arabic message) when the file can't be used at all.
 */
export function validateBackup(raw, allowEmpty = false) {
  if (!isObj(raw) || !Array.isArray(raw.words)) throw new BackupError('ملف غير صالح');
  if (raw.app && raw.app !== 'qamoosi') throw new BackupError('الملف ليس نسخة من هذا البرنامج');
  const format = Number(raw.format ?? raw.version ?? 1);
  if (!Number.isFinite(format) || format < 1) throw new BackupError('ملف غير صالح');
  if (format > FORMAT) throw new BackupError('النسخة من إصدار أحدث، حدّث البرنامج أولاً');
  const now = Date.now();
  const skipped = { words: 0, lessons: 0, grammar: 0, quizzes: 0, files: 0 };
  const take = (arr, fn, kind) => {
    const out = [];
    const seen = new Set();
    for (const r of Array.isArray(arr) ? arr : []) {
      try {
        const c = fn(r, now);
        if (c.id && seen.has(c.id)) { skipped[kind]++; continue; }   // the same record twice in the file
        if (c.id) seen.add(c.id);
        out.push(c);
      } catch { skipped[kind]++; }
    }
    return out;
  };
  const lessons = take(raw.lessons, cleanLessonRec, 'lessons');
  const words = take(raw.words, cleanWordRec, 'words');
  const grammar = take(raw.grammar, cleanTopicRec, 'grammar');
  const quizzes = take(raw.quizzes, cleanQuizRec, 'quizzes');
  // links: a word / topic pointing to a lesson that isn't in the file just has no lesson
  const lessonIds = new Set(lessons.map(l => l.id));
  for (const r of [...words, ...grammar]) if (r.lessonId && !lessonIds.has(r.lessonId)) r.lessonId = '';
  // attached files: only those a topic in the file refers to
  const wanted = new Map(grammar.flatMap(t => t.files.map(f => [f.id, f])));
  const files = new Map();
  let total = 0;
  for (const m of Array.isArray(raw.media) ? raw.media : []) {
    try {
      if (!isObj(m) || !wanted.has(String(m.id))) throw new Error('not linked');
      const blob = decodeFile(m);
      total += blob.size;
      if (total > MAX.totalBytes) throw new Error('too big');
      files.set(String(m.id), { blob, name: wanted.get(String(m.id)).name, type: blob.type });
    } catch { skipped.files++; }
  }
  if (!allowEmpty && !words.length && !lessons.length && !grammar.length && !quizzes.length) throw new BackupError('الملف فارغ أو تالف');
  return {
    format,
    data: { words, lessons, grammar, quizzes, files },
    counts: { words: words.length, lessons: lessons.length, grammar: grammar.length, quizzes: quizzes.length, files: files.size },
    skipped,
  };
}

/* ---------------- planning ---------------- */
const unionPairs = (a = [], b = []) => {
  const seen = new Set(a.map(x => normEn(x.en)));
  return [...a, ...b.filter(x => !seen.has(normEn(x.en)) && seen.add(normEn(x.en)))];
};
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const freeId = (id, taken, prefix) => (id && !taken.has(id) ? id : uid(prefix));

/** What to write: { words, lessons, grammar, quizzes, files, report }. Pure (reads the store, writes nothing). */
export function planImport(valid, mode = 'merge') {
  const s = store.state;
  const restore = mode === 'restore';
  const report = { added: 0, updated: 0, unchanged: 0, lessons: 0, grammar: 0, quizzes: 0, files: 0 };
  const out = { words: [], lessons: [], grammar: [], quizzes: [], files: [] };

  // lessons: same id, else same name
  const lessonMap = new Map();
  const lessonIds = new Set(s.lessons.map(l => l.id));
  for (const l of valid.data.lessons) {
    const local = s.lessons.find(x => x.id === l.id) || s.lessons.find(x => normAny(x.name) === normAny(l.name))
      || (!l.id && out.lessons.find(x => normAny(x.name) === normAny(l.name)));
    if (local) {
      lessonMap.set(l.id, local.id);
      if (restore && local.name !== l.name && !out.lessons.includes(local)) { out.lessons.push({ ...local, name: l.name, updatedAt: store.nextStamp(local) }); report.lessons++; }
      continue;
    }
    const id = freeId(l.id, lessonIds, 'l');
    lessonIds.add(id);
    lessonMap.set(l.id, id);
    out.lessons.push({ ...l, id, updatedAt: Math.max(l.updatedAt, Date.now()) });
    report.lessons++;
  }
  const lessonFor = id => (id ? lessonMap.get(id) || (s.lessons.some(l => l.id === id) ? id : '') : '');

  // words: same id, else the same English word
  const byId = new Map(s.words.map(w=>[w.id,w]));
  const wordIds = new Set(byId.keys());
  const changes = new Map();
  const byEn = new Map(s.words.map(w => [normEn(w.en), w]));
  for (const w of valid.data.words) {
    const lessonId = lessonFor(w.lessonId);
    const local = byId.get(w.id) || (s.words.length || !w.id ? byEn.get(normEn(w.en)) : null);
    if (!local) {
      const id = freeId(w.id, wordIds, 'w');
      wordIds.add(id);
      const n = { ...w, id, lessonId, updatedAt: Math.max(w.updatedAt, Date.now()) };
      byEn.set(normEn(n.en), n);
      changes.set(n.id,n);
      report.added++;
      continue;
    }
    let n;
    if (restore) {
      n = { ...local, ...w, id: local.id, lessonId: lessonId || (w.lessonId ? local.lessonId : ''), createdAt: Math.min(local.createdAt || w.createdAt, w.createdAt) };
      ['examples', 'note', 'sentence', 'stats', 'ipa'].forEach(k => { if (w[k] === undefined) delete n[k]; });
    } else {
      n = { ...local, ar: store.uniqMeanings([...local.ar, ...w.ar]), lessonId: local.lessonId || lessonId };
      const ex = unionPairs(local.examples, w.examples);
      if (ex.length) n.examples = ex;
      if (!local.note && w.note) n.note = w.note;
      if (!local.sentence && w.sentence) n.sentence = w.sentence;
      const tries = st => (st ? st.c + st.w : 0);
      if (w.stats && tries(w.stats) > tries(local.stats)) n.stats = w.stats;
    }
    const { updatedAt: _a, ...before } = local;
    const { updatedAt: _b, ...after } = n;
    if (sameJson(before, after)) { report.unchanged++; continue; }
    n.updatedAt = store.nextStamp(local);
    byEn.set(normEn(n.en), n);
    changes.set(n.id,n);
    report.updated++;
  }

  out.words = [...changes.values()];

  // grammar topics: same id, else the same title
  const topicIds = new Set(s.grammar.map(t => t.id));
  const fileIds = new Set();
  for (const t of valid.data.grammar) {
    const lessonId = lessonFor(t.lessonId);
    const local = s.grammar.find(x => x.id === t.id) || s.grammar.find(x => normAny(x.title) === normAny(t.title));
    let n;
    if (!local) {
      const id = freeId(t.id, topicIds, 'g');
      topicIds.add(id);
      n = { ...t, id, lessonId, updatedAt: Math.max(t.updatedAt, Date.now()) };
    } else if (restore) {
      n = { ...local, ...t, id: local.id, lessonId: lessonId || local.lessonId };
      if (!t.extra) delete n.extra;
    } else {
      const have = new Set((local.files || []).map(f => f.id));
      n = {
        ...local, body: local.body?.trim() ? local.body : t.body, lessonId: local.lessonId || lessonId,
        files: [...(local.files || []), ...t.files.filter(f => !have.has(f.id))],
      };
      const extra = unionPairs(local.extra, t.extra);
      if (extra.length) n.extra = extra;
    }
    if (local) {
      const { updatedAt: _a, ...before } = local;
      const { updatedAt: _b, ...after } = n;
      if (sameJson(before, after)) continue;
      n.updatedAt = store.nextStamp(local);
    }
    out.grammar.push(n);
    report.grammar++;
    n.files.forEach(f => fileIds.add(f.id));
  }
  // files of the topics written (and of unchanged topics that lack them on this device)
  for (const [id, f] of valid.data.files) {
    const linked = fileIds.has(id) || s.grammar.some(t => (t.files || []).some(x => x.id === id));
    if (linked) { out.files.push({ id, ...f }); report.files++; }
  }

  // quiz results: by id; the same result is never added twice
  const quizIds = new Set(s.quizzes.map(q => q.id));
  for (const q of valid.data.quizzes) {
    if (quizIds.has(q.id)) {
      if (!restore) continue;
      const local = s.quizzes.find(x => x.id === q.id);
      if (sameJson({ ...local, updatedAt: 0 }, { ...q, updatedAt: 0 })) continue;
      out.quizzes.push({ ...q, updatedAt: store.nextStamp(local) });
    } else out.quizzes.push(q);
    report.quizzes++;
  }
  return { ...out, report };
}

/** Validated backup → written on the device in one transaction. */
export async function importBackup(valid, mode = 'merge') {
  const plan = planImport(valid, mode);
  await store.applyImport(plan);
  return { ...plan.report, skipped: Object.values(valid.skipped).reduce((a, b) => a + b, 0) };
}
