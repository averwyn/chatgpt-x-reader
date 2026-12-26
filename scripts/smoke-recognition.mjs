// Explicit opt-in check using real public X media and the local CPU models.
// Logs counts only. Never send these calls to the deployed public Worker.
import assert from "node:assert/strict";
import worker from "../worker.js";
import {localRecognizer} from "./recognition/local.mjs";

const http=process.argv.includes("--http");
const recognizer=http ? undefined : localRecognizer();
let seq=0;
async function read(id,args) {
  const request = new Request("http://127.0.0.1:8787/mcp",{
    method:"POST",redirect:"manual",signal:AbortSignal.timeout(150000),
    headers:{"content-type":"application/json"},
    body:JSON.stringify({jsonrpc:"2.0",id:++seq,method:"tools/call",
      params:{name:"read_x_post",arguments:{url:"https://x.com/i/status/"+id,...args}}})
  });
  const response=http ? await fetch(request) : await worker.fetch(request,{RECOGNIZER:recognizer});
  assert.equal(response.status,200);
  const {result,error}=await response.json();
  assert.ok(!error && !result.isError && result.content.length===1,"Expected text-only MCP response");
  return JSON.parse(result.content[0].text);
}

try {
  const {ocr,images}=await read("2122980933049389144",{include_ocr:true,image_index:1});
  assert.equal(images,undefined);
  assert.equal(ocr.status,"available");
  assert.ok(ocr.items[0].text.length>50);
  console.log("OCR",ocr.items[0].model,ocr.items[0].text.length,"characters");

  const captioned=await read("2071584779762385202",{transcribe_if_missing:true});
  assert.equal(captioned.subtitles.status,"available");
  assert.equal(captioned.transcript.status,"not_needed");
  console.log("Existing captions",captioned.subtitles.cues.length,"cues");

  // Spoken narration without a public WebVTT track.
  let audio_segment=1, end=0;
  for (let n=0;n<2;n++) {
    const {transcript:s,subtitles}=await read("2012490445998129463",{transcribe_if_missing:true,audio_segment});
    assert.equal(subtitles.status,"no_track");
    assert.equal(s.transport,"hls_audio");
    assert.equal(s.status,"partial");
    assert.equal(s.start_ms,end);
    assert.ok(s.next_segment>audio_segment && s.cues.length>0);
    assert.ok(s.cues.every(c=>c.text && c.start_ms>=s.start_ms && c.end_ms>c.start_ms && c.end_ms<=s.end_ms));
    console.log("Speech",s.language,s.start_ms,s.end_ms,s.cues.length,"cues");
    end=s.end_ms;
    audio_segment=s.next_segment;
  }

  const args={include_comments:true,comments_sort:"mixed",comments_pages:3,comments_limit:100};
  const {comments:c}=await read("1598014522098208769",args);
  assert.ok(c.pages_read>=2 && c.items.length>20 && c.unique_comments>=c.items.length);
  assert.equal(new Set(c.items.map(item=>item.id)).size,c.items.length);
  console.log("Comments",c.pages_read,"pages,",c.unique_comments,"unique,",c.items.length,"returned");
} finally {
  recognizer?.close();
}
