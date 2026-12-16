import test from 'node:test';
import assert from 'node:assert/strict';
import { importEntries, pdfPageText } from '../js/ocr.js';
import { makeQuestions } from '../js/questions.js';
import { validateBackup } from '../js/backup.js';
const pairs = text => importEntries({text}).map(i=>[i.word,i.ar]);
test('translated rows, sentences, CSV and duplicates',()=>{
  assert.deepEqual(pairs('apple = تفاحة\nI like apples. | أحب التفاح.\nكتاب,book\napple\tتفاح'),[
    ['apple',['تفاحة','تفاح']],['I like apples.',['أحب التفاح.']],['book',['كتاب']]]);
  assert.deepEqual(pairs('School\nمدرسة\nThe cat is here.\nالقطة هنا.'),[['School',['مدرسة']],['The cat is here.',['القطة هنا.']]]);
  assert.ok(pairs('garden = ح د ي ق ة').every(([,a])=>!a));
});
test('columns in PDF content-stream order become visual rows',async()=>{
  const items=[['school',10,100],['river',10,70],['مدرسة',200,100],['نهر',200,70]].map(([str,x,y])=>({str,height:12,transform:[12,0,0,12,x,y]}));
  const page={getTextContent:async()=>({items}),cleanup(){}};
  assert.deepEqual(pairs(await pdfPageText({getPage:async()=>page},1)),[['school',['مدرسة']],['river',['نهر']]]);
});
const words = [['fast','سريع','عاجل'],['quick','سَرِيع'],['river','نهر'],['sea','بحر'],['see','يرى'],['tree','شجرة'],['unknown']].map(([en,...ar])=>({en,id:en,ar}));
test('no repeated prompts, undecided words, duplicate answers or overlapping translations',()=>{
  for(const type of ['en2ar','ar2en','mix','listen']) for(let i=0;i<80;i++){
    const qs=makeQuestions(words,20,type);
    assert.equal(qs.length,6);
    assert.equal(new Set(qs.map(q=>q.w.id)).size,6);
    if(type==='mix')assert.equal(new Set(qs.map(q=>q.t)).size,3);
    for(const {w,opts,answer,t} of qs){
      assert.equal(opts[answer].en,w.en);
      assert.ok(opts.length>=2&&opts.length<=4);
      assert.ok(opts.every(o=>o.ar.length));
      if(t==='listen')assert.ok(!(['sea','see'].includes(w.en)&&opts.filter(o=>['sea','see'].includes(o.en)).length>1));
      else assert.ok(opts.filter(o=>['fast','quick'].includes(o.en)).length<=1);
    }
  }
});
test('retry one mistake using original choices, no one-option quizzes',()=>{
  assert.equal(makeQuestions([words[2]],10,'en2ar',words).length,1);
  assert.equal(makeQuestions(words.slice(0,2),2,'ar2en').length,0);
});
test('backup supports pending meanings and long translated sentences',()=>{
  const b=validateBackup({words:[{id:'a',en:'school',ar:[]},{id:'b',en:'The town is beautiful. '.repeat(10),ar:['المدينة جميلة. '.repeat(15)]}]});
  assert.equal(b.counts.words,2);
});
