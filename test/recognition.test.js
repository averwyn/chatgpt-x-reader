import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";
import {cloudRecognizer} from "../src/cloud/recognizer.js";

const post = "https://x.com/example/status/42";
const cdn = "https://video.twimg.com/amplify_video/42/";
const photo = "https://pbs.twimg.com/media/photo.jpg";
const media = [
  {type:"video",url:cdn+"high.mp4",formats:[{url:cdn+"master.m3u8"},{url:cdn+"low.mp4",bitrate:64000}]},
  {type:"photo",url:photo,altText:"Author supplied description"}
];
const master = '#EXTM3U\n#EXT-X-MEDIA:NAME="Audio",TYPE=AUDIO,GROUP-ID="audio-64000",URI="sound.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=100\nvideo.m3u8';
const audio = '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:3,\na.m4s\n#EXTINF:2,\nb.m4s\n#EXT-X-ENDLIST';
const files = {"master.m3u8":master,"sound.m3u8":audio,"init.mp4":"init","a.m4s":"first","b.m4s":"second","low.mp4":"movie"};
const stub = {
  ocr:{model:"test-ocr",lines:[{text:"识别文字",confidence:0.93},{text:"line 2",confidence:0.72}]},
  asr:{model:"test-asr",language:"en",duration_ms:5000,cues:[{start_ms:100,end_ms:1700,text:"The meeting starts."}]}
};

function fixture(t,routes={},items=media) {
  const requests=[], jobs=[];
  t.mock.method(globalThis,"fetch",async (url,config)=>{
    requests.push({url:String(url),redirect:config?.redirect});
    if (String(url)==="https://api.fxtwitter.com/2/status/42") {
      return Response.json({status:{id:"42",text:"Main post",media:{all:items}}});
    }
    if (String(url).startsWith(photo)) {
      return new Response(Uint8Array.of(255,216,255,1,255,217),{headers:{"content-type":"image/jpeg"}});
    }
    const name = String(url).slice(cdn.length);
    const data = {...files,...routes}[name];
    if (typeof data==="function") return data();
    return data ? new Response(data) : new Response(null,{status:404});
  });
  return {requests,jobs,async read(options,results=stub) {
    const env = results ? {RECOGNIZER:results.fetch ? results : {async fetch(req) {
      const u=new URL(req.url);
      const task=u.pathname.slice(1);
      jobs.push({task,language:u.searchParams.get("language"),input:await req.text()});
      if (!results[task]) throw Error("offline");
      return Response.json(results[task]);
    }}} : {};
    const response=await worker.fetch(new Request("http://local/mcp",{method:"POST",body:JSON.stringify({
      jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"read_x_post",arguments:{url:post,...options}}
    })}),env);
    const {result,error}=await response.json();
    return error ?? {...JSON.parse(result.content[0].text),blocks:result.content.length};
  }};
}

test("recognition is explicit, validates arguments and cannot be configured by untrusted callers",async t=>{
  const f=fixture(t);
  for (const args of [{include_ocr:"false"},{transcribe_if_missing:1},{skip_silence:"false"},{vad:"true"},{speech_language:"en?bad=1"},{audio_segment:0}]) {
    assert.equal((await f.read(args)).code,-32602);
  }
  assert.equal(f.requests.length,0);
  await f.read({include_subtitles:true});
  const r=await f.read({include_ocr:true,transcribe_if_missing:true,RECOGNIZER:"https://untrusted.invalid"},null);
  assert.equal(r.ocr.status,"not_configured");
  assert.equal(r.transcript.status,"not_configured");
  assert.equal(r.subtitles.status,"no_track");
  assert.equal(r.text,"Main post");
  assert.equal(f.jobs.length,0);
  assert.ok(f.requests.every(q=>q.url.endsWith("/42") || q.url===cdn+"master.m3u8"));
});

test("OCR on its own returns legible text, confidence and position with no binary or ALT substitution",async t=>{
  const f=fixture(t);
  const r=await f.read({include_ocr:true});
  assert.equal(r.ocr.status,"available");
  assert.equal(r.ocr.items[0].text,"识别文字\nline 2");
  assert.equal(r.ocr.items[0].low_confidence_lines,1);
  assert.equal(r.ocr.items[0].index,1);
  assert.equal(r.blocks,1);
  assert.equal(r.images,undefined);
  assert.equal(f.jobs.length,1);
  assert.equal(f.jobs[0].task,"ocr");
  assert.equal(f.requests.length,2);
  assert.equal(r.media_details[1].alt,"Author supplied description");
});

test("image and OCR share one download, failed OCR cannot hide the photo or article",async t=>{
  const f=fixture(t);
  const r=await f.read({include_ocr:true,include_images:true,image_index:1},{});
  assert.equal(r.ocr.status,"unavailable");
  assert.equal(r.images.status,"available");
  assert.equal(r.blocks,2);
  assert.equal(r.status,"complete");
  assert.equal(f.requests.length,2);
  const empty=await f.read({include_ocr:true},{ocr:{lines:[]}});
  assert.equal(empty.ocr.status,"no_text");
  assert.equal(empty.ocr.items[0].text,"");
});

test("cloud exhaustion preserves the MCP post, attachment and original caption status, with no retry",async t=>{
  const f=fixture(t);
  let calls=0,record;
  const binding=cloudRecognizer({async run() {
    calls++;
    throw Object.assign(Error("private details"),{internalCode:3036});
  }},{get:()=>record,put:(_,value)=>{record=value;}},"8000");
  const plain=await f.read({include_images:true,include_subtitles:true},binding);
  assert.equal(plain.status,"complete");
  assert.equal(calls,0);
  const r=await f.read({include_images:true,include_ocr:true},binding);
  assert.equal(r.text,"Main post");
  assert.equal(r.ocr.items[0].error,"quota_exhausted");
  assert.equal(r.images.status,"available");
  assert.equal(r.blocks,2);
  const next=await f.read({transcribe_if_missing:true},binding);
  assert.equal(next.transcript.error,"quota_exhausted");
  assert.equal(next.subtitles.status,"no_track");
  assert.equal(next.status,"complete");
  assert.doesNotMatch(JSON.stringify([r,next]),/private details/);
  assert.equal(calls,1);
});

test("transcribe audio fragments in playlist order with an explicit language hint, never download the video variant",async t=>{
  const f=fixture(t);
  const r=await f.read({transcribe_if_missing:true,speech_language:"en"});
  assert.equal(r.subtitles.status,"no_track");
  assert.equal(r.transcript.status,"available");
  assert.equal(r.transcript.source,"speech_recognition");
  assert.equal(r.transcript.transport,"hls_audio");
  assert.equal(r.transcript.cues[0].text,"The meeting starts.");
  assert.deepEqual(f.jobs,[{task:"asr",language:"en",input:"initfirstsecond"}]);
  assert.ok(f.requests.every(q=>q.redirect==="manual" && !q.url.includes("video.m3u8") && !q.url.includes("low.mp4")));
});

test("prefer published subtitles, do not transcribe on a language mismatch or caption read error",async t=>{
  const f=fixture(t,{"master.m3u8":master+'\n#EXT-X-MEDIA:TYPE=SUBTITLES,LANGUAGE="en",URI="en.vtt"',
    "en.vtt":"WEBVTT\n\n00:01.000 --> 00:02.000\nOriginal."});
  const r=await f.read({transcribe_if_missing:true});
  assert.equal(r.subtitles.status,"available");
  assert.equal(r.transcript.status,"not_needed");
  assert.equal((await f.read({transcribe_if_missing:true,subtitle_language:"zh"})).subtitles.status,"no_match");
  assert.equal(f.jobs.length,0);
  assert.ok(!f.requests.some(q=>q.url.endsWith("sound.m3u8")));
});

test("use a bounded MP4 when there is no separate audio, distinguish silence from recognition failure",async t=>{
  const f=fixture(t,{"master.m3u8":"#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800\nmain.m3u8"});
  const args={transcribe_if_missing:true};
  const r=await f.read(args,{asr:{cues:[],duration_ms:5000}});
  assert.equal(r.transcript.transport,"mp4");
  assert.equal(r.transcript.status,"no_speech");
  assert.deepEqual(r.transcript.cues,[]);
  assert.equal(f.jobs[0].input,"movie");
  const failed=await f.read(args,{});
  assert.equal(failed.transcript.status,"unavailable");
  assert.equal(failed.status,"complete");
});

test("reject encrypted, cross-origin, missing and redirected audio fragments without stitching gaps",async t=>{
  let source=audio;
  const f=fixture(t,{"sound.m3u8":()=>new Response(source),"evil.m4s":()=>Response.redirect("https://untrusted.invalid")});
  for(const bad of [audio+"\n#EXT-X-KEY:METHOD=AES-128",audio.replace("a.m4s","https://untrusted.invalid/x.m4s"),
    audio.replace("a.m4s","missing.m4s"),audio.replace("a.m4s","evil.m4s")]){
    source=bad;
    const r=await f.read({transcribe_if_missing:true});
    assert.equal(r.transcript.status,"unavailable");
    assert.equal(r.status,"complete");
  }
  assert.equal(f.jobs.length,0);
  assert.ok(!f.requests.some(q=>q.url.includes("untrusted.invalid") || q.url.endsWith("low.mp4")));
});

test("long audio is resumable, timestamps are on the original video clock",async t=>{
  const track='#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n'+"#EXTINF:3.0,\na.m4s\n".repeat(18)+"#EXT-X-ENDLIST";
  const f=fixture(t,{"sound.m3u8":track});
  const first=(await f.read({transcribe_if_missing:true},{asr:{...stub.asr,duration_ms:48000}})).transcript;
  assert.equal(first.status,"partial");
  assert.equal(first.next_segment,17);
  const last=(await f.read({transcribe_if_missing:true,audio_segment:first.next_segment})).transcript;
  assert.equal(last.cues[0].start_ms,48100);
  assert.equal(last.next_segment,undefined);
  assert.equal((await f.read({transcribe_if_missing:true,audio_segment:19})).transcript.status,"out_of_range");
  assert.equal(f.jobs.length,2);
});

const playlist=n=>'#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n'+
  Array.from({length:n},(_,i)=>"#EXTINF:3,\n"+(i+1)+".m4s\n").join("")+"#EXT-X-ENDLIST";
const audioFiles=Object.fromEntries(Array.from({length:40},(_,i)=>[(i+1)+".m4s",String(i+1)+","]));

test("a suspect ending is marked partial on the video clock, with no silent retry or gap on earlier cache slices",async t=>{
  let runs=0,record;
  const binding=cloudRecognizer({async run() {
    runs++;
    return {text:"Good day. Thanks",words:[{word:"Good",start:0,end:4},
      {word:"day.",start:4,end:10.9},{word:"Thanks",start:10.9,end:10.9}]};
  }},{get:()=>record,put:(_,v)=>{record=v;}},"8000");
  const f=fixture(t,{"sound.m3u8":playlist(40),...audioFiles});
  const args={transcribe_if_missing:true,speech_mode:"economy",audio_start_seconds:18,audio_end_seconds:30};
  const p=(await f.read(args,binding)).transcript;
  assert.equal(p.status,"partial");
  assert.equal(p.omitted_from_ms,28900);
  assert.deepEqual(p.review_range,{audio_start_seconds:28,audio_end_seconds:30});
  assert.equal(p.next_segment,undefined);
  assert.match(p.coverage,/末尾/);
  assert.equal(p.cues.at(-1).end_ms,28900);
  const prefix=(await f.read({...args,audio_end_seconds:24},binding)).transcript;
  assert.equal(prefix.status,"available");
  assert.equal(prefix.omitted_from_ms,undefined);
  assert.equal(prefix.cues.at(-1).clipped,true);
  assert.equal(prefix.usage.neurons,0);
  assert.equal(runs,1);
});

test("a failed window does not block a later read or hide missing audio",async t=>{
  let blocked=true,calls=0,record;
  const binding=cloudRecognizer({async run(){
    calls++;
    return {transcription_info:{duration:3},segments:[],usage:{neurons:2.33}};
  }},{get:()=>record,put:(_,v)=>{record=v;}},"8");
  const f=fixture(t,{"sound.m3u8":playlist(1),"1.m4s":()=>new Response("data",{status:blocked ? 404 : 200})});
  const read=async()=>(await f.read({transcribe_if_missing:true},binding)).transcript;
  assert.equal((await read()).status,"unavailable");
  assert.equal(calls,0);
  blocked=false;
  assert.equal((await read()).status,"no_speech");
  assert.equal((await read()).usage.neurons,0);
  assert.equal(calls,1);
});

test("price the whole selected HLS range with no audio, model or budget required",async t=>{
  const f=fixture(t,{"sound.m3u8":playlist(40)});
  const args={estimate_transcription:true};
  const full=await f.read(args,null);
  assert.equal(full.transcript?.status,"estimated");
  assert.deepEqual(full.transcript.plan,{mode:"standard",video_ms:120000,start_ms:0,end_ms:120000,estimated_neurons:93.26});
  const ranged=await f.read({...args,transcribe_if_missing:true,speech_mode:"economy",audio_start_seconds:49,audio_end_seconds:61});
  assert.deepEqual(ranged.transcript.plan,{mode:"economy",video_ms:120000,start_ms:48000,end_ms:63000,
    estimated_neurons:10.285,estimated_budget_neurons:11.314});
  const two=await f.read({...args,speech_mode:"economy",audio_end_seconds:96});
  assert.equal(two.transcript.plan.estimated_budget_neurons,67.882);
  assert.equal(ranged.transcript.usage,undefined);
  assert.equal(ranged.transcript.next_segment,undefined);
  assert.ok(f.requests.every(r=>r.url.endsWith("/42") || r.url.endsWith(".m3u8")));
  assert.equal(f.jobs.length,0);
});

test("a missing track or a truncated HLS decode preserves diagnostics without advancing",async t=>{
  const f=fixture(t,{"sound.m3u8":playlist(40),...audioFiles});
  const options={transcribe_if_missing:true};
  const noAudio=await f.read(options,{asr:{no_audio:true,duration_ms:0,cues:[]}});
  assert.equal(noAudio.transcript.status,"no_audio");
  const usage={provider:"workers_ai",cached:false,neurons:5};
  const short=await f.read(options,{asr:{...stub.asr,duration_ms:10000,usage}});
  assert.equal(short.transcript.status,"unavailable");
  assert.equal(short.transcript.next_segment,undefined);
  assert.deepEqual(short.transcript.usage,usage);
  assert.deepEqual(short.transcript.cues,[]);
});

test("time ranges are half-open, retain the full fragment clock and stop the cursor at the requested end",async t=>{
  const f=fixture(t,{"sound.m3u8":playlist(40),...audioFiles});
  const args={transcribe_if_missing:true,audio_start_seconds:30,audio_end_seconds:84};
  const first=(await f.read(args,{asr:{...stub.asr,duration_ms:48000}})).transcript;
  assert.equal(first.segment,11);
  assert.equal(first.start_ms,30000);
  assert.equal(first.cues[0].start_ms,30100);
  assert.equal(first.next_segment,27);
  const last=(await f.read({...args,audio_segment:27},{asr:{...stub.asr,duration_ms:6000}})).transcript;
  assert.equal(last.end_ms,84000);
  assert.equal(last.next_segment,undefined);
  assert.equal(last.status,"available");
  assert.equal(f.jobs[1].input,"init27,28,");
  assert.equal((await f.read({...args,audio_segment:29})).transcript.status,"out_of_range");
  assert.equal(f.requests.filter(r=>r.url.endsWith(".m4s")).length,18);
});

test("bad ranges and unsupported economy inputs never silently trigger a full-price inference",async t=>{
  const f=fixture(t,{"master.m3u8":"#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800\nmain.m3u8"});
  for (const args of [{speech_mode:"cheap"},{audio_start_seconds:-1},{audio_end_seconds:0},
    {estimate_transcription:1},{audio_start_seconds:6,audio_end_seconds:6},{speech_mode:"economy",speech_language:"zh"}]) {
    assert.equal((await f.read({transcribe_if_missing:true,...args})).code,-32602);
  }
  assert.equal(f.requests.length,0);
  for (const args of [{audio_start_seconds:12},{audio_end_seconds:10},{speech_mode:"economy"}]) {
    assert.equal((await f.read({transcribe_if_missing:true,...args})).transcript.status,"unsupported");
  }
  assert.equal(f.jobs.length,0);
  assert.ok(!f.requests.some(r=>r.url.endsWith(".mp4")));
});

test("a published caption track takes priority even when quoting or requesting economy speech",async t=>{
  const f=fixture(t,{"master.m3u8":master+'\n#EXT-X-MEDIA:TYPE=SUBTITLES,LANGUAGE="en",URI="en.vtt"',
    "en.vtt":"WEBVTT\n\n00:01.000 --> 00:02.000\nOriginal."});
  for (const args of [{estimate_transcription:true},{transcribe_if_missing:true,speech_mode:"economy"}]) {
    const r=await f.read(args);
    assert.equal(r.transcript?.status,"not_needed");
    assert.equal(r.subtitles.cues[0].text,"Original.");
  }
  assert.equal(f.jobs.length,0);
});

test("a long-video window shares overlapping in-flight and completed work, preserving timeline and language isolation",async t=>{
  let now=0,record,release,entered;
  const calls=[];
  const waiting=new Promise(resolve=>{release=resolve;});
  const started=new Promise(resolve=>{entered=resolve;});
  const binding=cloudRecognizer({async run(_name,input) {
    const ids=atob(input.audio).slice(4).split(",").filter(Boolean).map(Number);
    calls.push(ids);
    if (calls.length===1) {entered();await waiting;}
    return {transcription_info:{duration:ids.length*3,language:"en"},usage:{neurons:ids.length*2},
      segments:ids.map((id,i)=>({start:i*3,end:i*3+3,text:"segment "+id}))};
  }},{get:()=>record,put:(_,v)=>{record=v;}},"8000",()=>now);
  let source=playlist(40);
  const f=fixture(t,{"sound.m3u8":()=>new Response(source),...audioFiles});
  const read=async args=>(await f.read({transcribe_if_missing:true,...args},binding)).transcript;
  const first=read({audio_segment:9});
  await started;
  const overlap=read({audio_segment:17});
  // Give the requests a chance to meet in the real parser before resolving.
  await new Promise(resolve=>setImmediate(resolve));
  release();
  assert.equal((await first).next_segment,25);
  const hit=await overlap;
  assert.equal(hit.usage.cached,true);
  assert.equal(hit.usage.neurons,0);
  assert.equal(hit.next_segment,25);
  assert.equal(hit.cues[0].text,"segment 17");
  assert.equal(hit.cues[0].start_ms,48000);
  assert.equal(hit.end_ms,72000);
  const before=await read({});
  assert.equal(before.next_segment,9);
  assert.deepEqual(calls[1],[1,2,3,4,5,6,7,8]);
  now+=20*60000;
  const slice=await read({audio_start_seconds:30,audio_end_seconds:39});
  assert.deepEqual(slice.cues.map(c=>c.text),["segment 11","segment 12","segment 13"]);
  assert.equal(slice.usage.neurons,0);
  assert.equal(slice.next_segment,undefined);
  assert.equal(record.used,48);
  assert.equal(f.requests.filter(r=>r.url.endsWith(".m4s")).length,24);
  assert.equal((await read({audio_segment:9,speech_language:"en"})).usage.cached,false);
  source=source.replace("9.m4s","29.m4s");
  assert.equal((await read({audio_segment:9})).usage.cached,false);
  now+=61*60000;
  assert.equal((await read({audio_segment:9})).usage.cached,false);
  assert.deepEqual(Object.keys(record).sort(),["day","used"]);
});
