import test from 'node:test';
import assert from 'node:assert/strict';
import { extractWords, pdfPageText } from '../js/ocr.js';
import { arabicMeaning, normalizeText, grammarText } from '../js/quality.js';

test('reject low confidence and broken tokens without extracting pieces', () => {
  const data = { words: [
    { text: 'mountain', confidence: 55 },
    { text: 'River, river! b00k #test xz zzzt yyyyy HhHhHh xyz12 qwrtyxx', confidence: 94 },
    { text: 'go ox school school', confidence: 92 }
  ] };
  assert.deepEqual(extractWords(data).map(i => i.word), ['river','go','ox','school']);
});
test('Arabic shaping, direction controls and broken translations', () => {
  assert.equal(normalizeText('\u202dﻛﺘﺎﺏ\u202c'), 'كتاب');
  assert.equal(normalizeText('مد\u200cرسة'), 'مدرسة');
  for (const t of ['ك ت ا ب', 'س', '�كتاب', 'بببب', 'س م', 'نهر test', 'Ø§Ù„']) assert.equal(arabicMeaning(t),false,t);
  for (const t of ['كِتَاب','يرسم','من أجل']) assert.ok(arabicMeaning(t));
  assert.deepEqual(extractWords({text:'ك ت ا ب، مَدْرَسَة مدرسة'},'ara').map(i=>i.word),['مدرسة']);
});
test('Grammar preserves sentences and drops uncertain OCR', () => {
  assert.equal(grammarText({text:'I go to school.\nالمدرسة جميلة.\nك ت ا ب'}),'I go to school.\nالمدرسة جميلة.');
  assert.equal(grammarText({words:[{text:'Hello',confidence:94},{text:'junk',confidence:25}]}),'Hello');
});
test('broken PDF layers request a fresh image read', async () => {
  const doc = {getPage:async()=>({getTextContent:async()=>({items:[{str:'Example school ك ت ا ب'}]}),cleanup(){}})};
  assert.equal(await pdfPageText(doc,1),'');
});
