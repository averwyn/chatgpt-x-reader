import test from "node:test";
import assert from "node:assert/strict";
import {cloudFetch,objectHandler} from "../src/cloud/entry.js";

const url="https://x.com/i/status/42";
const call=args=>({jsonrpc:"2.0",id:"r1",method:"tools/call",
  params:{name:"read_x_post",arguments:{url,...args}}});
function invoke(namespace,msg,path="/mcp") {
  const request=new Request("https://public.example"+path,{method:"POST",
    headers:{"Authorization":"sample","Cookie":"private=value"},
    body:JSON.stringify(msg)});
  return cloudFetch(request,{RECOGNIZER:namespace});
}
async function data(r) {
  const {id,result}=await r.json();
  assert.equal(id,"r1");
  return {...JSON.parse(result.content[0].text),blocks:result.content.length};
}
function mockReader(t,limit="8000") {
  let record,inside=false;
  const calls=[],jobs=[],sources=[];
  const handler=objectHandler({async run(model) {
    assert.ok(inside);
    jobs.push(model);
    if (model.includes("gemma")) return {choices:[{message:{content:"Room 42"},finish_reason:"stop"}],usage:{neurons:7}};
    return {transcription_info:{duration:3,language:"en"},segments:[{start:0,end:2,text:"Good morning"}],usage:{neurons:2}};
  }},{get:()=>record,put:(_,v)=>{record=v;}},limit);
  const namespace={getByName(name) {
    assert.equal(name,"x-reader");
    return {async fetch(req) {
      assert.equal(req.headers.get("authorization"),null);
      assert.equal(req.headers.get("cookie"),null);
      assert.equal(new URL(req.url).pathname,"/mcp");
      const body=await req.clone().json();
      assert.equal(body.params.arguments.extra,undefined);
      assert.equal(body.params._meta,undefined);
      calls.push(body);
      inside=true;
      try {return await handler.fetch(req);}
      finally {inside=false;}
    }};
  }};
  const root="https://video.twimg.com/a/";
  const photo="https://pbs.twimg.com/media/test.jpg";
  t.mock.method(globalThis,"fetch",async value=>{
    const src=String(value);
    sources.push({inside,src});
    if(src==="https://api.fxtwitter.com/2/status/42") return Response.json({status:{
      id:"42",text:"Main post",media:{all:[{type:"photo",url:photo},
        {type:"video",url:root+"movie.mp4",formats:[{url:root+"master.m3u8"}]}]}
    }});
    if (src.startsWith(photo)) return new Response(Uint8Array.of(255,216,255,1,255,217),{headers:{"content-type":"image/jpeg"}});
    if (src===root+"master.m3u8") return new Response('#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,NAME="A",URI="sound.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=100\nv.m3u8');
    if (src===root+"sound.m3u8") return new Response('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:3,\na.m4s\n#EXT-X-ENDLIST');
    if (src===root+"init.mp4" || src===root+"a.m4s") return new Response("part");
    throw Error("unexpected URL");
  });
  return {calls,jobs,sources,namespace,budget:()=>record};
}

test("plain reads, MCP control messages, invalid inputs and private URLs never invoke the object",async t=>{
  const r=mockReader(t);
  assert.equal((await data(await invoke(r.namespace,call({include_ocr:false})))).text,"Main post");
  for (const method of ["initialize","tools/list","ping"]) {
    assert.ok((await (await invoke(r.namespace,{jsonrpc:"2.0",id:1,method})).json()).result);
  }
  for (const path of ["/ocr","/asr","/other"]) assert.equal((await invoke(r.namespace,call({include_ocr:true}),path)).status,404);
  assert.equal((await (await invoke(r.namespace,call({include_images:"true"}))).json()).error.code,-32602);
  assert.equal((await data(await invoke(r.namespace,call({url:"https://example.com",include_ocr:true})))).status,"unavailable");
  assert.equal(r.calls.length,0);
  assert.deepEqual(r.sources.map(s=>s.inside),[false]);
});

test("one object request owns post fetch, image encoding, HLS, recognition, cache and MCP response",async t=>{
  const r=mockReader(t);
  const msg=call({include_images:true,include_ocr:true,transcribe_if_missing:true,extra:"ignore me"});
  msg.params._meta={private:true};
  const first=await data(await invoke(r.namespace,msg));
  assert.equal(first.blocks,2);
  assert.equal(first.images.status,"available");
  assert.equal(first.ocr.items[0].text,"Room 42");
  assert.equal(first.transcript.transport,"hls_audio");
  assert.equal(first.transcript.cues[0].text,"Good morning");
  assert.equal(r.calls.length,1);
  const second=await data(await invoke(r.namespace,msg));
  assert.equal(second.ocr.items[0].usage.cached,true);
  assert.equal(second.transcript.usage.cached,true);
  assert.equal(r.jobs.length,2);
  assert.equal(r.budget().used,9);
  assert.equal(r.calls.length,2);
  assert.ok(r.sources.length>=10 && r.sources.every(s=>s.inside));
});

test("zero AI budget still offloads media, leaves original images and captions available and spends nothing",async t=>{
  const r=mockReader(t,"0");
  const post=await data(await invoke(r.namespace,call({include_images:true,include_ocr:true,transcribe_if_missing:true})));
  assert.equal(post.images.status,"available");
  assert.equal(post.ocr.status,"not_configured");
  assert.equal(post.subtitles.status,"no_track");
  assert.equal(post.transcript.status,"not_configured");
  assert.equal(r.calls.length,1);
  assert.equal(r.jobs.length,0);
  assert.equal(r.budget(),undefined);
  assert.ok(r.sources.every(s=>s.inside && !s.src.includes("sound.m3u8")));
});

test("the gateway forwards quotes and ranges even when inference is disabled",async t=>{
  const r=mockReader(t,"0");
  const options={estimate_transcription:true,speech_mode:"economy",audio_start_seconds:0,audio_end_seconds:2};
  const p=await data(await invoke(r.namespace,call(options)));
  assert.equal(r.calls.length,1);
  assert.equal(p.transcript.status,"estimated");
  assert.equal(p.transcript.plan.estimated_neurons,2.057);
  assert.deepEqual(r.calls[0].params.arguments,{url,...options});
  assert.equal(r.jobs.length,0);
  assert.ok(!r.sources.some(s=>s.src.endsWith(".m4s") || s.src.endsWith(".mp4")));
});

test("pass through the original object response stream without reserializing it or redoing work on failure",async t=>{
  const r=mockReader(t);
  for (const option of ["include_thread","include_comments","include_images","include_ocr","include_subtitles","transcribe_if_missing"]) {
    const result=new Response("stream");
    const ns={getByName:()=>({fetch:async()=>result})};
    const response=await invoke(ns,call({[option]:true}));
    assert.equal(response,result);
    assert.equal(response.bodyUsed,false);
  }
  for (const fetch of [async()=>{throw Error("internal details");},async()=>new Response("internal details",{status:503})]) {
    const failed=await invoke({getByName:()=>({fetch})},call({transcribe_if_missing:true}));
    const {result}=await failed.json();
    assert.equal(result.isError,true);
    assert.doesNotMatch(JSON.stringify(result),/internal details/);
  }
  assert.equal(r.sources.length,0);
});
