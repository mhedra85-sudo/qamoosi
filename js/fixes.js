// One-off repairs of saved data.
// 2026-12-08: a big import (an exam PDF) fell back to a weak translation source and saved unrelated
// meanings for some words (clean → «التقاط», boxes → «التراثية»…). A word is repaired only when its
// meanings are exactly the known wrong ones, so anything the user chose or edited is left alone.
// Runs at every start (cheap, and words that arrive later from the group get repaired too).
import * as store from './store.js';

// English word → [wrong meanings as saved, correct meanings]
const BAD_MEANINGS = {
  'al-baliana': [['البيليانة'], ['البلينا']],
  academic: [['مصطلحي'], ['أكاديمي', 'دراسي']],
  accept: [['قبول المخاطر'], ['يقبل', 'يوافق على']],
  according: [['الإنهاء'], ['وفقًا لـ', 'حسب']],
  ali: [['ع'], ['علي']],
  are: [['يعتبر'], ['يكونون', 'تكونون']],
  award: [['مكافأة نهاية الخدمة'], ['جائزة', 'مكافأة']],
  away: [['إبعاد'], ['بعيدًا']],
  bin: [['خانة'], ['سلة مهملات', 'صندوق']],
  boxes: [['التراثية'], ['صناديق']],
  clean: [['التقاط'], ['ينظّف', 'نظيف']],
  closes: [['إغلاق'], ['يغلق']],
  copy: [['النسخ'], ['نسخة', 'ينسخ']],
  dialogue: [['محادثات'], ['حوار', 'محادثة']],
  each: [['بعضهما'], ['كل', 'كل واحد']],
  equivalent: [['الطرفين'], ['مكافئ', 'معادل']],
  exam: [['الفحص'], ['امتحان', 'اختبار']],
  expresses: [['8- تعرب عما يلي'], ['يعبّر عن']],
  fits: [['ئد'], ['يناسب', 'يلائم']],
  for: [['لصالح'], ['لـ', 'من أجل']],
  gloves: [['الكثير'], ['قفازات']],
  goes: [['وغني'], ['يذهب']],
  important: [['شخصية هامة'], ['مهم']],
  language: [['اللغة السائدة'], ['لغة']],
  marks: [['الدرجة'], ['درجات', 'علامات']],
  of: [['لفريق'], ['من', 'لـ']],
  opening: [['المهرجانات'], ['افتتاح', 'فتحة']],
  per: [['هو'], ['لكل']],
  preserve: [['بإعادة'], ['يحفظ', 'يحافظ على']],
  prevent: [['شامل'], ['يمنع', 'يحول دون']],
  puts: [['لمخرجات الأمان'], ['يضع']],
  "student's": [['الطالب (الطلاب'], ['الخاص بالطالب']],
  stop: [['سناد ; مهماز, توقف'], ['يتوقف', 'توقّف']],
  structure: [['منظومة'], ['تركيب', 'بنية']],
  the: [['أفضل'], ['أداة التعريف (ال)']],
  to: [['مع'], ['إلى', 'لـ']],
  vocabulary: [['المفردات الأساسية'], ['مفردات']],
  writing: [['التحرير'], ['كتابة']],
};

// compare without diacritics, direction marks, tatweel or spaces
const norm = s => String(s).replace(/[‎‏ً-ٰٟـ\s]/g, '');
const same = (a, b) => a.length === b.length && a.every((x, i) => norm(x) === norm(b[i]));

/** Returns how many words were repaired. */
export async function repairKnownMeanings() {
  let n = 0;
  for (const w of [...store.state.words]) {
    const fix = BAD_MEANINGS[String(w.en).toLowerCase()];
    if (!fix || !same(w.ar, fix[0])) continue;
    try {
      await store.saveWord({ id: w.id, en: w.en, ar: fix[1], lessonId: w.lessonId });
      n++;
    } catch (e) { console.warn('repair', w.en, e); }
  }
  return n;
}
