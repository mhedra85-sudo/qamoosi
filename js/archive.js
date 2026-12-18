// HM4: magic, metadata length, metadata SHA-256, JSON metadata, then raw binary parts.
// Blob slices keep large scans out of the JS string heap and off the network.
import { validateBackup, planImport, BackupError, FORMAT } from './backup.js';
import * as store from './store.js';
import * as db from './db.js';
import { snapshotDocuments, insertDocuments, undoDocuments } from './documents.js';
import { CACHE, modelUrls, refresh } from './neural.js';

const keys = ['voice','rate','human','smart','speakers','cameraMode','ocrLang','quizPrefs','lastLesson','lesson','aiProvider','aiTab'].map(k=>'q:'+k);
const magic = 'HM4\n';
const block = 4 * 1024 * 1024;
const check = (ok, message='ملف النسخة ناقص أو تالف') => { if(!ok) throw new BackupError(message); };
async function sha(blob) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
}
async function fingerprint(blob) {
  const sums = [];
  for(let i=0;i<blob.size;i+=block) sums.push(await sha(blob.slice(i,i+block)));
  return [...await sha(new Blob(sums))].map(x=>x.toString(16).padStart(2,'0')).join('');
}
function validateCore(raw, full) {
  const v = validateBackup(raw, full);
  check(!v.skipped.words && (raw.counts?.words == null || raw.counts.words===v.counts.words),
    'عدد الكلمات غير مطابق أو توجد كلمات تالفة. أعد تصدير النسخة.');
  if(full) for(const k of ['words','grammar','lessons','quizzes']){
    check(!v.skipped[k] && v.counts[k]===raw.counts[k], 'تعذر التحقق من جميع السجلات. احتفظ بالنسخة الأصلية.');
  }
  return v;
}
export async function pack(){
  check(db.mode()==='idb','تعذّر فتح التخزين الدائم');
  const {words,lessons,grammar,quizzes}=store.state;
  const raw={app:'qamoosi',format:FORMAT,exportedAt:new Date().toISOString(),
    words:words.map(({rec,img,...word})=>word),lessons,grammar,quizzes,
    counts:{words:words.length,lessons:lessons.length,grammar:grammar.length,quizzes:quizzes.length,documents:0,files:0},
    preferences:{},parts:[]};
  for(const k of keys) if(localStorage.getItem(k)!==null) raw.preferences[k]=localStorage.getItem(k);
  validateCore(raw,true);
  const blobs=[];
  async function add(kind,id,blob,more={}){
    check(blob instanceof Blob && (more.size==null||more.size===blob.size),'تعذر قراءة ملف محفوظ. لم يتم إنشاء نسخة ناقصة.');
    raw.parts.push({kind,id,...more,size:blob.size,type:blob.type,hash:await fingerprint(blob)});
    blobs.push(blob);
  }
  for(const {id,blob,...info} of await snapshotDocuments()){
    await add('doc',id,blob,info);
    raw.counts.documents++;
  }
  const linked=new Set(grammar.flatMap(t=>(t.files||[]).map(f=>f.id)));
  for(const id of linked){
    await add('attachment',id,(await store.getMedia(id))?.blob);
    raw.counts.files++;
  }
  for(const kind of ['audio','media']){
    for(const row of await db.getAll(kind)){
      if(kind==='audio'||row.id.startsWith('img|')) await add(kind,row.id,row.blob);
    }
  }
  if(globalThis.caches && await caches.has(CACHE)){
    const c=await caches.open(CACHE);
    for(const url of modelUrls){
      const res=await c.match(url);
      if(res) await add('model',url,await res.blob());
    }
  }
  const meta=new Blob([JSON.stringify(raw)]);
  check(meta.size<=128*1024*1024,'بيانات الفهرس كبيرة جدًا');
  const n=new DataView(new ArrayBuffer(4));
  n.setUint32(0,meta.size);
  return {blob:new Blob([magic,n,await sha(meta),meta,...blobs],{type:'application/octet-stream'}),counts:raw.counts};
}

export async function unpack(file){
  if(await file.slice(0,4).text()!==magic){
    check(file.size<512*1024*1024);
    return validateCore(JSON.parse(await file.text()),false);
  }
  const header=new DataView(await file.slice(0,40).arrayBuffer());
  const len=header.getUint32(4);
  let pos=40+len;
  check(len<=128*1024*1024&&pos<=file.size);
  const meta=file.slice(40,pos);
  check((await sha(meta)).every((x,i)=>x===header.getUint8(8+i)));
  const raw=JSON.parse(await meta.text());
  check(Array.isArray(raw.parts)&&!raw.media&&raw.app==='qamoosi');
  const v=validateCore(raw,true);
  const linked=new Map(v.data.grammar.flatMap(t=>t.files.map(f=>[f.id,f])));
  const seen=new Set();
  v.documents=[]; v.cached=[]; v.models=[]; v.preferences=raw.preferences||{};
  for(const part of raw.parts){
    const {kind,id,size,type,hash}=part;
    const key=kind+':'+id;
    check(typeof id==='string'&&id.length&&id.length<=2000&&!seen.has(key));
    seen.add(key);
    check(Number.isSafeInteger(size)&&size>=0&&pos+size<=file.size&&typeof type==='string');
    const blob=file.slice(pos,pos+size,type);
    pos+=size;
    check(await fingerprint(blob)===hash);
    if(kind==='doc'){
      const {name,section,time}=part;
      check(/^[\w.-]{1,128}$/.test(id)&&typeof name==='string'&&name.length<=1024&&typeof section==='string'&&Number.isFinite(time));
      check(/^(image\/|application\/pdf$)/i.test(type)||/\.(pdf|png|jpe?g|webp|heic|gif|bmp|avif)$/i.test(name));
      v.documents.push({id,name,section,time,size,blob,hash});
    }else if(kind==='attachment'){
      check(linked.has(id));
      v.data.files.set(id,{...linked.get(id),blob});
    }else if(kind==='model'){
      check(modelUrls.includes(id));
      v.models.push({id,blob});
    }else{
      check(kind==='audio'||(kind==='media'&&id.startsWith('img|')));
      v.cached.push({store:kind,put:{id,blob,at:Date.now()}});
    }
  }
  check(pos===file.size&&v.data.files.size===linked.size&&linked.size===raw.counts.files&&v.documents.length===raw.counts.documents);
  v.counts.documents=v.documents.length;
  v.counts.files=linked.size;
  return v;
}

export async function apply(v,mode){
  check(db.mode()==='idb','تعذر فتح التخزين الدائم');
  const plan=planImport(v,mode);
  const pending=[];
  if(v.documents?.length){
    const existing=new Map((await snapshotDocuments()).map(x=>[x.id,x]));
    for(const row of v.documents){
      let id=row.id;
      const old=existing.get(id);
      if(old){
        if(old.blob && old.size===row.size && await fingerprint(old.blob)===row.hash)continue;
        id='doc_'+row.hash;
        if(existing.has(id)){
          check(await fingerprint(existing.get(id).blob)===row.hash);
          continue;
        }
      }
      const {hash,...item}=row;
      pending.push({...item,id});
    }
  }
  plan.cached=[];
  for(const op of v.cached||[]) if(mode==='restore'||!await db.get(op.store,op.put.id))plan.cached.push(op);
  await insertDocuments(pending);
  try{await store.applyImport(plan);}
  catch(e){await undoDocuments(pending);throw e;}
  let preferencesFailed=false;
  try{
    for(const k of keys){
      const value=v.preferences?.[k];
      if(typeof value==='string'&&(mode==='restore'||localStorage.getItem(k)===null)) localStorage.setItem(k,value);
    }
    if(v.models?.length){
      const c=await caches.open(CACHE);
      for(const {id,blob} of v.models) if(mode==='restore'||!await c.match(id))await c.put(id,new Response(blob));
      await refresh();
    }
  }catch{preferencesFailed=true;}
  if(pending.length)window.dispatchEvent(new Event('q:documents'));
  return {...plan.report,documents:pending.length,preferencesFailed,skipped:Object.values(v.skipped).reduce((a,b)=>a+b,0)};
}
