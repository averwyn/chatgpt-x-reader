import test from "node:test";
import assert from "node:assert/strict";
import {cloudRecognizer} from "../src/cloud/recognizer.js";
import {recognizePictures} from "../src/recognition.js";
import {readTranscript} from "../src/platforms/x-audio.js";

const photo = (text="标题\nRoom 42",finish_reason="stop",neurons=3.62)=>({
  choices:[{message:{content:text},finish_reason}],usage:{neurons}
});
const speech = {
  transcription_info:{language:"zh",duration:3.008},
  segments:[{start:0.12,end:1.5,text:" 早上好 "},{start:1.6,end:3.01,text:"开会了"}],
  usage:{neurons:2.33772925}
};
const pictures={status:"available",total:1,items:[{index:1,kind:"photo"}]};
const files=[{bytes:Uint8Array.of(1,2,3),mime:"image/png"}];
function client(run,limit="8000") {
  let record, now=Date.parse("2026-12-26T23:55:00Z");
  const storage={get:()=>structuredClone(record),put:(_,data)=>{record=structuredClone(data);}};
  const open=()=>cloudRecognizer({run},storage,limit,()=>now);
  const service=open();
  return {service,open,advance:ms=>{now+=ms;},record:()=>record,
    async call(body="pixels",path="/ocr",mime="image/png",headers={}) {
      const r=await service.fetch(new Request("https://recognizer.internal"+path,{
        method:"POST",body,headers:{"Content-Type":mime,...headers}
      }));
      return {status:r.status,...await r.json()};
    }};
}

test("Gemma receives only inline image bytes, detects truncation and supplies no made-up confidence",async ()=>{
  let input,model;
  const {service}=client(async (name,args)=>{model=name;input=args;return photo(undefined,"length");});
  const ocr=await recognizePictures(service,pictures,files);
  assert.equal(model,"@cf/google/gemma-4-26b-a4b-it");
  assert.equal(input.messages[0].content[1].image_url.url,"data:image/png;base64,AQID");
  assert.equal(input.chat_template_kwargs.enable_thinking,false);
  assert.equal(ocr.status,"partial");
  assert.equal(ocr.items[0].text,"标题\nRoom 42");
  assert.equal(ocr.items[0].confidence_available,false);
  assert.equal(ocr.items[0].low_confidence_lines,undefined);
  assert.deepEqual(ocr.items[0].usage,{provider:"workers_ai",cached:false,neurons:3.62});
  const empty=await recognizePictures(client(async()=>photo("[NO_TEXT]")).service,pictures,files);
  assert.equal(empty.status,"no_text");
});

test("Whisper receives base64 MP4, preserves timestamps in ms, distinguishes silence from invalid results",async ()=>{
  const jobs=[];
  const c=client(async (name,inputs)=>{
    jobs.push({name,inputs});
    return jobs.length===1 ? speech : jobs.length===2 ? {...speech,segments:[]} : {text:"missing timing"};
  });
  const {cues,duration_ms,language,usage}=await c.call("abc","/asr?language=zh","audio/mp4");
  assert.equal(jobs[0].name,"@cf/openai/whisper-large-v3-turbo");
  assert.deepEqual(jobs[0].inputs,{audio:"YWJj",task:"transcribe",language:"zh",vad_filter:true,condition_on_previous_text:false});
  assert.equal(duration_ms,3008);
  assert.equal(language,"zh");
  assert.equal(usage.neurons,2.338);
  assert.deepEqual(cues,[{start_ms:120,end_ms:1500,text:"早上好"},{start_ms:1600,end_ms:3008,text:"开会了"}]);
  const silent=await c.call("abc","/asr","video/mp4",{"X-Media-Duration-Ms":"3008"});
  assert.deepEqual(silent.cues,[]);
  assert.ok(!("language" in jobs[1].inputs));
  assert.equal((await c.call("bad","/asr","audio/mp4")).error,"recognition_failed");
});

test("a runaway chart label never fills the OCR response, ordinary repetitions are preserved",async ()=>{
  const repeating="Chart\n5%\n5%\nSource\n"+"1%\n".repeat(600);
  const c=client(async()=>photo(repeating,"length",58.928));
  const ocr=await recognizePictures(c.service,pictures,files);
  assert.equal(ocr.status,"partial");
  assert.equal(ocr.items[0].text,"Chart\n5%\n5%\nSource\n1%");
  assert.equal(ocr.items[0].usage.neurons,58.928);
});

test("the cloud can process image pairs concurrently without mixing up image indices or failed items",async ()=>{
  let active=0,peak=0;
  const c=client(async (_model,input)=>{
    peak=Math.max(peak,++active);
    const text=atob(input.messages[0].content[1].image_url.url.split(",")[1]);
    await new Promise(resolve=>setTimeout(resolve,text==="a" ? 20 : 1));
    active--;
    if (text==="c") throw Error("offline");
    return photo(text);
  });
  const images={status:"available",total:4,items:[1,2,3,4].map(index=>({index,kind:"photo"}))};
  const data=["a","b","c","d"].map(bytes=>({bytes,mime:"image/png"}));
  const ocr=await recognizePictures({...c.service,parallelImages:true},images,data);
  assert.equal(peak,2);
  assert.equal(ocr.status,"partial");
  assert.deepEqual(ocr.items.map(i=>[i.index,i.text]),[[1,"a"],[2,"b"],[3,undefined],[4,"d"]]);
  assert.equal(ocr.items[2].error,"recognition_failed");
});

test("reject unsupported input, oversized media and MP4 without a bounded duration before inference",async ()=>{
  let runs=0;
  const c=client(async()=>{runs++;return speech;});
  for(const args of [["abc","/bad"],["","/ocr"],["x","/ocr","text/plain"],
    ["x","/asr?language=bad%20lang","audio/mp4"],["mp4","/asr","video/mp4"],
    ["mp4","/asr","video/mp4",{"X-Media-Duration-Ms":"90001"}],[new Uint8Array(1536*1024+1)]]) {
    assert.ok((await c.call(...args)).status>=400);
  }
  assert.equal(runs,0);
});

test("distinct jobs reserve atomically, identical requests coalesce and only totals persist",async ()=>{
  let runs=0,release,entered;
  const waiting=new Promise(resolve=>{release=resolve;});
  const started=new Promise(resolve=>{entered=resolve;});
  const c=client(async()=>{runs++;entered();await waiting;return photo();},"125");
  const first=c.call("private-bytes");
  await started;
  const second=c.call("private-bytes");
  const over=await c.call("other");
  assert.equal(over.error,"daily_limit");
  release();
  const [a,b]=await Promise.all([first,second]);
  assert.equal(a.usage.cached,false);
  assert.deepEqual(b.usage,{provider:"workers_ai",cached:true,neurons:0});
  assert.equal((await c.call("private-bytes")).usage.cached,true);
  assert.equal(runs,1);
  assert.doesNotMatch(JSON.stringify(c.record()),/private-bytes|Room|标题|image/);
  assert.equal((await c.call("other")).status,200);
  assert.equal(runs,2);
  c.advance(16*60*1000);
  assert.equal((await c.call("private-bytes")).usage.cached,false);
  assert.equal(runs,3);
});

test("daily budget survives restarts, expires at UTC midnight and fails closed on bad config",async ()=>{
  let runs=0;
  const run=async()=>{runs++;return photo("hello","stop",32);};
  const c=client(run,"130");
  assert.equal((await c.call()).status,200);
  const denied=await recognizePictures(c.open(),pictures,files);
  assert.equal(denied.items[0].error,"daily_limit");
  assert.match(denied.coverage,/预算/);
  c.advance(5*60*1000);
  assert.equal((await c.call("second")).status,200);
  for(const cap of ["0","-5","NaN","10001",""]) assert.ok((await client(run,cap).call()).status>=400);
  assert.equal(runs,2);
});

test("late completion of yesterday's inference cannot refund today's budget",async ()=>{
  let entered,release;
  const started=new Promise(resolve=>{entered=resolve;});
  const waiting=new Promise(resolve=>{release=resolve;});
  let runs=0;
  const c=client(async()=>{
    if (++runs===1) { entered(); await waiting; }
    return photo("line","stop",10);
  },"125");
  const first=c.call("yesterday");
  await started;
  c.advance(5*60*1000);
  assert.equal((await c.call("today")).status,200);
  release();
  assert.equal((await first).status,200);
  assert.equal((await c.call("later")).error,"daily_limit");
  assert.equal(runs,2);
});

test("missing usage retains the reservation, repeated inputs are free, language hints have separate caches",async ()=>{
  const c=client(async()=>({...speech,usage:undefined}),"120");
  const speak=language=>c.call("same","/asr?language="+language,"audio/mp4");
  const first=await speak("zh");
  assert.equal(first.status,200);
  assert.equal(first.usage.neurons,undefined);
  assert.equal((await speak("zh")).usage.neurons,0);
  assert.equal((await speak("en")).error,"daily_limit");
});

const duration=ms=>({"X-Media-Duration-Ms":String(ms)});
const cheap={text:"Good morning. 早上好！",words:[
  {word:"Good",start:0,end:0.5},{word:" morning.",start:0.6,end:1.5},
  {word:" 早上好！",start:1.6,end:2.98}
]};

test("known speech duration reserves only one window and reconciles before the next one",async ()=>{
  let runs=0;
  const c=client(async()=>{runs++;return speech;},"6");
  const send=body=>c.call(body,"/asr","audio/mp4",duration(3008));
  assert.equal((await send("first")).usage?.neurons,2.338);
  assert.equal((await send("second")).status,200);
  assert.equal((await send("third")).error,"daily_limit");
  assert.equal((await send("first")).usage.neurons,0);
  assert.equal(runs,2);
  assert.equal(c.record().used,4.676);
});

test("economy is explicit, separates cache keys and labels unreported usage as an estimate",async ()=>{
  const jobs=[];
  const c=client(async(name,input)=>{jobs.push({name,input});return jobs.length===1 ? cheap : speech;});
  const send=mode=>c.call("abc","/asr"+mode,"audio/mp4",duration(3000));
  const r=await send("?mode=economy");
  assert.equal(jobs[0].name,"@cf/openai/whisper");
  assert.deepEqual(jobs[0].input,{audio:[97,98,99]});
  assert.equal(r.usage.neurons,undefined);
  assert.equal(r.usage.estimated_neurons,2.057);
  assert.equal(c.record().used,3.086);
  assert.deepEqual(r.cues,[{start_ms:0,end_ms:1500,text:"Good morning."},{start_ms:1600,end_ms:2980,text:"早上好！"}]);
  assert.equal((await send("?mode=economy")).usage.neurons,0);
  assert.equal((await send("")).usage.cached,false);
  assert.equal(jobs.length,2);
});

test("economy refuses unknown durations, oversized arrays, unsupported settings and suspicious speech without retry",async ()=>{
  let runs=0;
  const c=client(async()=>++runs===1 ? {text:"thanks",words:[{word:"thanks",start:0,end:28.98}]} :
    {text:"thanks ".repeat(30),words:Array.from({length:30},(_,i)=>({word:"thanks",start:i/10,end:(i+1)/10}))});
  const path="/asr?mode=economy";
  for (const [route,mime,ms,body] of [[path,"audio/mp4"],[path,"video/mp4",3000],
    [path,"audio/mp4",61000],[path,"audio/mp4",3000,new Uint8Array(1024*1024+1)],
    [path+"&language=zh","audio/mp4",3000],["/asr?mode=foo","audio/mp4",3000],["/ocr?mode=economy","image/png",3000]]) {
    assert.ok((await c.call(body ?? "abc",route,mime,ms ? duration(ms) : {})).status>=400);
  }
  assert.equal(runs,0);
  for (const body of ["silence","loop"]) {
    const res=await c.call(body,path,"audio/mp4",duration(3000));
    assert.equal(res.error,"unreliable_transcript");
    assert.equal(res.cues,undefined);
    assert.equal((await c.call(body,path,"audio/mp4",duration(3000))).error,res.error);
  }
  assert.equal(runs,2);
  c.advance(16*60*1000);
  await c.call("silence",path,"audio/mp4",duration(3000));
  assert.equal(runs,3);
});

test("only a short zero-duration tail can be discarded after a timed prefix",async ()=>{
  const badEnd={text:"Good morning. Thank you.",words:[
    {word:"Good",start:0,end:4.2},{word:"morning.",start:4.2,end:8.9},
    {word:"Thank",start:8.9,end:8.9},{word:"you.",start:9.9,end:10}
  ]};
  const c=client(async()=>badEnd);
  const send=ms=>c.call("abc","/asr?mode=economy","audio/mp4",duration(ms));
  const page=await send(10000);
  assert.equal(page.omitted_from_ms,8900);
  assert.deepEqual(page.cues,[{start_ms:0,end_ms:8900,text:"Good morning."}]);
  assert.equal((await send(24000)).error,"unreliable_transcript");
});

test("account quota, model restrictions and transient errors have different safe fallbacks",async t=>{
  let calls=0;
  const c=client(async()=>{calls++;throw Error("3036: private provider details");});
  const denied=await recognizePictures(c.service,pictures,files);
  assert.equal(denied.items[0].error,"quota_exhausted");
  assert.doesNotMatch(JSON.stringify(denied),/private provider/);
  t.mock.method(globalThis,"fetch",async()=>new Response("video"));
  const video={mp4:new URL("https://video.twimg.com/a.mp4"),duration:3.008};
  const stopped=await readTranscript(video,null,{},c.open());
  assert.equal(stopped.status,"unavailable");
  assert.equal(stopped.error,"quota_exhausted");
  assert.match(stopped.coverage,/额度/);
  assert.equal(calls,1);
  for (const [code,reason] of [[3040,"busy"],[5035,"model_unavailable"],[3006,"too_large"],[123,"recognition_failed"]]) {
    const f=client(async()=>{throw Object.assign(Error("private"),{code});});
    assert.equal((await f.call()).error,reason);
  }
  const result=await readTranscript(video,null,{},client(async()=>speech).service);
  assert.equal(result.status,"available");
  assert.equal(result.usage.provider,"workers_ai");
});
