import { normAr, normEn } from './util.js';

export const ready = w => !!w?.en?.trim() && w.ar?.some(s => s.trim());
const key = s => normEn(s).replace(/[^\p{L}\p{N}]+/gu,' ').trim();
const senses = w => new Set(w.ar.flatMap(a => a.split(/[,،؛;/|]/))
  .map(a => normAr(a).replace(/[^\p{L}\p{N}]+/gu,' ').trim()).filter(Boolean));
const shuffle = a => {
  for (let i=a.length-1; i>0; i--) {
    const j = Math.floor(Math.random()*(i+1));
    [a[i],a[j]] = [a[j],a[i]];
  }
  return a;
};
const types = ['en2ar','ar2en','listen'];
const homophones = ['to two too','one won','right write','sun son','sea see','there their theyre',
  'here hear','no know','new knew','by buy bye','our hour','blue blew','pair pear','ate eight','for four',
  'week weak','meet meat','be bee','read red reed','your youre','wear where','flower flour','night knight',
  'peace piece','which witch','rain reign','would wood','whole hole','wait weight','break brake','plain plane'];
const sound = new Map(homophones.flatMap(group => group.split(' ').map(w => [w,group])));

export function makeQuestions(pool, count, type, candidates = pool) {
  const words = shuffle(pool.filter(ready));
  const alternatives = shuffle(candidates.filter(ready));
  const meanings = new Map(alternatives.map(w => [w,senses(w)]));
  const used = new Set(), questions = [];
  let cycle = [];
  const limit = Math.min(200, Math.max(1, Math.floor(Number(count)) || 1));
  for (const w of words) {
    const en = key(w.en);
    if (!en || used.has(en)) continue;
    if (!cycle.length) cycle = shuffle([...types]);
    const t = type === 'mix' ? cycle[cycle.length-1] : types.includes(type) ? type : 'en2ar';
    const seen = new Set([en]), ar = new Set(meanings.get(w) || senses(w));
    const opts = [w];
    const offset = Math.floor(Math.random()*alternatives.length);
    for (let i=0; i<alternatives.length && opts.length<4; i++) {
      const other = alternatives[(offset+i)%alternatives.length];
      const name = key(other.en), meaningsOfOther = meanings.get(other);
      if (other.id === w.id || !name || seen.has(name)) continue;
      if (t === 'listen') {
        if (sound.has(en) && sound.get(en) === sound.get(name)) continue;
      } else if (!meaningsOfOther.size || [...meaningsOfOther].some(m => ar.has(m))) continue;
      opts.push(other);
      seen.add(name);
      for (const m of meaningsOfOther) ar.add(m);
    }
    if (opts.length < 2) continue;
    used.add(en);
    if (type === 'mix') cycle.pop();
    shuffle(opts);
    questions.push({ w,t,opts,answer:opts.indexOf(w) });
    if (questions.length >= limit) break;
  }
  return questions;
}
