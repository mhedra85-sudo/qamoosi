import test from 'node:test';
import assert from 'node:assert/strict';
import { importEntries } from '../js/ocr.js';
import { known, markEdges } from '../js/scan.js';

test('offline list accepts complete US and UK words and rejects plausible fragments',()=>{
  assert.ok(['colour','color','abbreviation','abnormal','computer','beautiful','running'].every(known));
  const text = 'apple blorppp scho xzzrrr mountain beautiful';
  assert.deepEqual(importEntries({text}).map(w=>w.word), ['apple','mountain','beautiful']);
});
test('a valid-looking crop at an image boundary is rejected even at high confidence',()=>{
  const words = ['ear','book','car'].map((text,i)=>({text,confidence:96,bbox:{x0:40*i,x1:40*i+39,y0:10,y1:35}}));
  const data = markEdges({words,rotation:90},60,120);
  assert.deepEqual(importEntries(data).map(w=>w.word),['book']);
});
test('do not silently attach a translation to a corrupt English fragment',()=>{
  assert.deepEqual(importEntries({text:'blorppp = تفاحة'}),[]);
  assert.deepEqual(importEntries({text:'I love my school. = أحب مدرستي.'})[0].ar,['أحب مدرستي.']);
});
test('reject interrupted words and low-confidence OCR',()=>{
  const words=['school-','-book','computer','tree'].map((text,i)=>({text,confidence:i===2?45:97}));
  assert.deepEqual(importEntries({words}).map(w=>w.word),['tree']);
});
