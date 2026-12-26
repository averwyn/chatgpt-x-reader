import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {cloudRecognizer} from "../src/cloud/recognizer.js";
import {readTranscript} from "../src/platforms/x-audio.js";

test("bundled AAC decoder is valid and excludes local user paths",()=>{
  const bytes=readFileSync(new URL("../src/cloud/decoder/aac_lc.wasm",import.meta.url));
  assert.ok(WebAssembly.validate(bytes));
  assert.ok(!/(?:[A-Z]:[\\/]Users[\\/]|\/(?:home|Users)\/)[^\\/\0]+[\\/]/i.test(bytes.toString("latin1")),
    "rebuild with --remap-path-prefix before publishing");
});

// Build the relevant ISO BMFF boxes in memory. A 32 kHz AAC-LC packet
// covers 32 ms. The artificial non-silent packet is never sent to a model.
const zero=Buffer.from("01182007","hex");
const maybe=Buffer.from("01182087","hex"); // Same size, nonzero max_sfb.
const repeat=(count,value)=>Array(count).fill(value);
function u32(...numbers) {
  const buf=Buffer.alloc(numbers.length*4);
  numbers.forEach((n,i)=>buf.writeUInt32BE(n,i*4));
  return buf;
}
function box(name,...parts) {
  const body=Buffer.concat(parts);
  return Buffer.concat([u32(body.length+8),Buffer.from(name),body]);
}
function init(rate=32000,config="1288",samples) {
  const asc=Buffer.from(config,"hex");
  const esds=box("esds",u32(0),Buffer.from([3,23+asc.length,0,1,0,4,15+asc.length,64,21]),
    Buffer.alloc(11),Buffer.from([5,asc.length]),asc,Buffer.from([6,1,2]));
  const mp4a=box("mp4a",u32(0,1,0,0,65552,0,rate*65536),esds);
  const table=box("stbl",box("stsd",u32(0,1),mp4a),...(samples ?? [box("stsz",u32(0,0,0))]));
  const media=box("mdia",box("mdhd",u32(0,0,0,rate,0,0)),box("hdlr",u32(0,0),Buffer.from("soun"),Buffer.alloc(12)),box("minf",table));
  const track=box("trak",box("tkhd",u32(3,0,0,2),Buffer.alloc(68)),media);
  const defaults=box("mvex",box("trex",u32(0,2,1,1024,0,0)));
  return Buffer.concat([box("ftyp",Buffer.from("iso5"),u32(0)),box("moov",track,...(samples ? [] : [defaults]))]);
}
function part(frames,base=0,offset=0) {
  const tfhd=box("tfhd",u32(0x02002a,2,1,1024,0x2000000));
  const tfdt=box("tfdt",u32(0,base));
  const trun=n=>box("trun",u32(0x201,frames.length,n,...frames.map(f=>f.length)));
  const moof=n=>box("moof",box("mfhd",u32(0,1)),box("traf",tfhd,tfdt,trun(n)));
  return Buffer.concat([moof(moof(0).length+8+offset),box("mdat",...frames)]);
}
function setup(limit="8000",run,detect) {
  let budget;
  const calls=[];
  const binding=cloudRecognizer({async run(model,args) {
    const bytes=Buffer.from(args.audio,"base64");
    calls.push(bytes);
    if (run) return run(model,args);
    return {transcription_info:{duration:4.096,language:"en"},segments:[],usage:{neurons:3.18}};
  }},{get:()=>budget,put:(_,value)=>{budget=value;}},limit,Date.now,detect);
  async function send(bytes,ms=4096,query="") {
    const response=await binding.fetch(new Request("https://recognizer.internal/asr"+query,{method:"POST",body:bytes,
      headers:{"content-type":"audio/mp4","X-Media-Duration-Ms":String(ms)}}));
    return response.json();
  }
  return {calls,binding,send,budget:()=>budget};
}

test("VAD is opt-in, cannot poison full-audio caches and does not charge for background",async()=>{
  const c=setup("100",undefined,()=>({scores:new Float32Array(128)}));
  const raw=Buffer.concat([init(),part(repeat(128,maybe))]);
  const original=await c.send(raw);
  const before=c.budget().used;
  const background=await c.send(raw,4096,"?vad=true");
  assert.equal(background.usage.cached,false);
  assert.equal(background.usage.neurons,0);
  assert.equal(background.vad.status,"applied");
  assert.equal(background.silence.intervals[0].reason,"vad");
  assert.equal(c.budget().used,before);
  assert.equal((await c.send(raw,4096,"?vad=true")).usage.cached,true);
  assert.equal((await c.send(raw,4096,"?vad=true&skip_silence=false")).model,original.model);
  assert.equal(c.calls.length,2);
});

test("one weak speech window protects the surrounding audio and the original clock",async()=>{
  const scores=new Float32Array(512);
  scores[225]=0.12;
  const raw=Buffer.concat([init(),part(repeat(512,maybe))]);
  const c=setup("10",(_,args)=>{
    const sent=Buffer.from(args.audio,"base64");
    const samples=sent.readUInt32BE(sent.indexOf("trun")+8);
    return {transcription_info:{duration:samples*.032},segments:[{start:1,end:1.3,text:"yes"}],usage:{neurons:2.4}};
  },()=>({scores}));
  const result=await c.send(raw,16384,"?vad=true");
  const [left,right]=result.silence.intervals;
  assert.ok(left.end_ms<=6400 && right.start_ms>=8032);
  assert.ok(result.silence.retained_ms>=3000);
  assert.equal(result.cues[0].start_ms,left.end_ms+1000);
  assert.equal(result.usage.neurons,2.4);
  assert.equal(result.duration_ms,16384);
});

test("ambiguous masked speech keeps the whole batch instead of dropping weak secondary phrases",async()=>{
  const scores=new Float32Array(512);
  scores[40]=0.77;
  scores[240]=0.056;
  scores[440]=0.012;
  const raw=Buffer.concat([init(),part(repeat(512,maybe))]);
  const c=setup("100",()=>({transcription_info:{duration:16.384},segments:[],usage:{neurons:12.74}}),
    ()=>({scores}));
  const result=await c.send(raw,16384,"?vad=true");
  assert.equal(c.calls[0].length,raw.length);
  assert.equal(result.vad.status,"uncertain");
  assert.equal(result.silence,undefined);
  assert.deepEqual(c.calls,[raw]);
});

test("invalid VAD output fails open and never charges a second ASR call",async()=>{
  const raw=Buffer.concat([init(),part(repeat(128,maybe))]);
  for (const detect of [undefined,()=>{throw Error("bad codec");},()=>({scores:[]}),()=>({scores:new Float32Array(128).fill(NaN)})]) {
    const c=setup("100",undefined,detect);
    const r=await c.send(raw,4096,"?vad=true");
    assert.equal(r.vad.status,"unavailable");
    assert.equal(r.silence,undefined);
    assert.deepEqual(c.calls,[raw]);
  }
});

test("background-only VAD pages advance, clip cached gaps and keep the default cache independent",async t=>{
  const c=setup("100",()=>({transcription_info:{duration:16.384},segments:[],usage:{neurons:12.74}}),
    ()=>({scores:new Float32Array(512)}));
  const manifest='#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n'+
    Array.from({length:19},(_,i)=>"#EXTINF:1.024,\n"+i+".m4s\n").join("")+"#EXT-X-ENDLIST";
  t.mock.method(globalThis,"fetch",async url=>{
    const name=new URL(url).pathname.slice(1);
    return new Response(name==="source.m3u8" ? manifest : name==="init.mp4" ? init() :
      part(repeat(32,maybe),parseInt(name,10)*32768));
  });
  const read=opts=>readTranscript({url:"https://video.twimg.com/video.m3u8"},{uri:"source.m3u8"},opts,c.binding);
  const page=await read({vad:true});
  assert.equal(page.status,"no_speech");
  assert.equal(page.next_segment,17);
  assert.match(page.coverage,/VAD/);
  assert.equal(page.usage.neurons,0);
  const slice=await read({vad:true,audio_start_seconds:3,audio_end_seconds:4});
  assert.equal(slice.usage.cached,true);
  assert.deepEqual(slice.silence.intervals,[{start_ms:2048,end_ms:4096,reason:"vad"}]);
  assert.equal((await read({})).usage.neurons,12.74);
  assert.equal(c.calls.length,1);
});

test("short batches and verified silence skip the neural detector",async()=>{
  let runs=0;
  const c=setup("100",undefined,()=>{runs++;});
  const clip=await c.send(Buffer.concat([init(),part(repeat(120,maybe))]),3840,"?vad=true");
  assert.equal(clip.vad.status,"short");
  const empty=await c.send(Buffer.concat([init(),part(repeat(128,zero))]),4096,"?vad=true");
  assert.equal(empty.vad.status,"silent");
  assert.equal(runs,0);
  assert.equal(c.calls.length,1);
});

test("confirmed silence bypasses both models and the ledger even below the speech reservation",async()=>{
  const c=setup("1");
  const audio=Buffer.concat([init(),part(repeat(128,zero))]);
  for (const route of ["","?mode=economy"]) {
    const r=await c.send(audio,4096,route);
    assert.equal(r.duration_ms,4096);
    assert.deepEqual(r.cues,[]);
    assert.equal(r.silence.skipped_ms,4096);
    assert.equal(r.silence.retained_ms,0);
    assert.equal(r.usage.neurons,0);
    assert.equal(r.model,undefined);
  }
  assert.equal(c.calls.length,0);
  assert.equal(c.budget(),undefined);
});

test("unknown AAC, short pauses, unsupported layouts and inconsistent clocks keep the original bytes",async()=>{
  const c=setup();
  const silent=part(repeat(128,zero));
  const inputs=[
    [init(),part(repeat(128,maybe))],
    [init(),part([...repeat(48,maybe),...repeat(32,zero),...repeat(48,maybe)])],
    [init(32000,"2a88"),silent],
    [init(),part(repeat(128,zero),0,1)],
    [init(),silent.subarray(0,-1)],
    [init(),part(repeat(64,zero)),part(repeat(64,zero),60000)],
    [init(),part(repeat(20,zero))],
  ];
  for (const input of inputs) {
    const raw=Buffer.concat(input);
    const r=await c.send(raw);
    assert.equal(r.silence,undefined);
    assert.deepEqual(c.calls.at(-1),raw);
  }
  assert.equal(c.calls.length,inputs.length);
});

test("X stereo silence declares five bands but uses ZERO_HCB in both channels",async()=>{
  const blank=Buffer.from("2111450014500147","hex");
  const right=Buffer.from(blank);
  right[6]|=0x08;
  const wrap=frame=>Buffer.concat([init(32000,"1290"),part(repeat(128,frame))]);
  const c=setup();
  assert.equal((await c.send(wrap(blank))).usage.neurons,0);
  assert.equal((await c.send(wrap(right))).silence,undefined);
  assert.equal(c.calls.length,1);
});

test("a direct MP4 bypasses inference only when every audio sample is silent",async()=>{
  const c=setup("100");
  const header=init(32000,"1288",[
    box("stsz",u32(0,4,128)),box("stco",u32(0,2,8,8+64*4+12)),box("stsc",u32(0,1,1,64,1))
  ]);
  async function direct(last) {
    const body=Buffer.concat([box("mdat",...repeat(64,zero),Buffer.alloc(12),...repeat(63,zero),last),header]);
    const r=await c.binding.fetch(new Request("https://recognizer.internal/asr",{method:"POST",body,
      headers:{"content-type":"video/mp4","X-Media-Duration-Ms":"4096"}}));
    return r.json();
  }
  assert.equal((await direct(zero)).usage.neurons,0);
  assert.equal((await direct(maybe)).usage.neurons,3.18);
  assert.equal(c.calls.length,1);
});

test("a last-moment sound retains at least three seconds and its position",async()=>{
  const c=setup("5",()=>({transcription_info:{duration:3.008},usage:{neurons:2.34},segments:[
    {start:2.89,end:2.98,text:"ok"}
  ]}));
  const audio=Buffer.concat([init(),part([...repeat(251,zero),...repeat(5,maybe)])]);
  const r=await c.send(audio,8192);
  assert.equal(r.silence.retained_ms,3008);
  assert.equal(r.cues[0].start_ms,8074);
  assert.equal(r.cues[0].end_ms,8164);
});

test("a bad decode of a compacted clip never returns misleading text or auto-retries at full cost",async()=>{
  const c=setup("100",()=>({transcription_info:{duration:1},usage:{neurons:1},segments:[
    {start:0,end:1,text:"partial"}
  ]}));
  const audio=Buffer.concat([init(),part([...repeat(256,zero),...repeat(128,maybe)])]);
  const r=await c.send(audio,12288);
  assert.equal(r.error,"recognition_failed");
  assert.equal(c.calls.length,1);
  assert.equal(c.budget().used,1);
});

test("a middle gap across fragment boundaries preserves both sides, timestamps and actual usage",async()=>{
  const c=setup("10",()=>({transcription_info:{duration:9.216},usage:{neurons:7.16},segments:[
    {start:0.2,end:4,text:"one"},{start:5.3,end:8.9,text:"two"}
  ]}));
  const audio=Buffer.concat([init(),part([...repeat(128,maybe),...repeat(128,zero)]),
    part([...repeat(128,zero),...repeat(128,maybe)],256*1024)]);
  const result=await c.send(audio,16384);
  assert.equal(result.duration_ms,16384);
  assert.equal(result.silence.retained_ms,9216);
  assert.equal(result.silence.skipped_ms,7168);
  assert.deepEqual(result.silence.intervals,[{start_ms:4608,end_ms:11776}]);
  assert.deepEqual(result.cues.map(q=>[q.start_ms,q.end_ms]),[[200,4000],[12468,16068]]);
  assert.equal(c.calls.length,1);
  assert.ok(c.calls[0].length<audio.length);
  assert.equal(c.budget().used,7.16);
  assert.equal((await c.send(audio,16384)).usage.neurons,0);
});

test("economy separates phrases at the cut and does not stretch a word into the next quiet guard",async()=>{
  const c=setup("8",()=>({text:"Good morning Please continue",words:[
    {word:"Good",start:0,end:1},{word:"morning",start:1,end:4.8},
    {word:"Please",start:5.1,end:5.6},{word:"continue",start:5.6,end:6}
  ]}));
  const audio=Buffer.concat([init(),part([...repeat(128,maybe),...repeat(256,zero),...repeat(128,maybe)])]);
  const result=await c.send(audio,16384,"?mode=economy");
  assert.deepEqual(result.cues,[{text:"Good morning",start_ms:0,end_ms:4608},
    {text:"Please continue",start_ms:12268,end_ms:13168}]);
  assert.equal(result.usage.neurons,undefined);
  assert.equal(result.usage.estimated_neurons,6.32);
  assert.equal(result.usage.reserved_neurons,7.348);
  assert.equal(c.budget().used,7.348);
});

test("a fully silent HLS page still advances, clips cached spans and supports a full-audio recheck",async t=>{
  const c=setup("8000",()=>({transcription_info:{duration:16.384},segments:[],usage:{neurons:12.74}}));
  const manifest='#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n'+
    Array.from({length:19},(_,i)=>"#EXTINF:1.024,\n"+i+".m4s\n").join("")+"#EXT-X-ENDLIST";
  t.mock.method(globalThis,"fetch",async url=>{
    const file=new URL(url).pathname.slice(1);
    return new Response(file==="a.m3u8" ? manifest : file==="init.mp4" ? init() :
      part(repeat(32,zero),parseInt(file,10)*32768));
  });
  const read=args=>readTranscript({url:"https://video.twimg.com/list.m3u8"},{uri:"a.m3u8"},args,c.binding);
  const first=await read({audio_segment:2});
  assert.equal(first.status,"no_speech");
  assert.equal(first.next_segment,18);
  assert.equal(first.start_ms,1024);
  assert.equal(first.silence.skipped_ms,16384);
  const slice=await read({audio_segment:4,audio_end_seconds:5});
  assert.equal(slice.usage.cached,true);
  assert.equal(slice.silence.skipped_ms,2048);
  assert.deepEqual(slice.silence.intervals,[{start_ms:3072,end_ms:5120}]);
  assert.equal(c.calls.length,0);
  const recheck=await read({audio_segment:2,skip_silence:false});
  assert.equal(recheck.usage.neurons,12.74);
  assert.equal(c.calls.length,1);
});
