// Explicit opt-in check using real public X media and local or cloud models.
// Defaults to loopback. Only --cloud with an explicit HTTPS endpoint can
// spend the deployed Worker's allowance. Do not log URLs or extracted text.
import assert from "node:assert/strict";
import worker from "../worker.js";
import {localRecognizer} from "./recognition/local.mjs";

const cloud=process.argv.includes("--cloud");
const http=cloud || process.argv.includes("--http");
const endpoint=cloud && process.argv[process.argv.indexOf("--cloud")+1];
const target=new URL(endpoint || "http://127.0.0.1:8787/mcp");
if (endpoint && (target.protocol!=="https:" || target.pathname!=="/mcp" ||
    target.search || target.hash || target.username || target.password)) {
  throw Error("Expected an HTTPS MCP endpoint without credentials or query parameters");
}
const recognizer=http ? undefined : localRecognizer();
let seq=0;
async function read(id,args) {
  const request = new Request(target,{
    method:"POST",redirect:"manual",signal:AbortSignal.timeout(150000),
    headers:{"content-type":"application/json"},
    body:JSON.stringify({jsonrpc:"2.0",id:++seq,method:"tools/call",
      params:{name:"read_x_post",arguments:{url:"https://x.com/i/status/"+id,...args}}})
  });
  const start=performance.now();
  const response=http ? await fetch(request) : await worker.fetch(request,{RECOGNIZER:recognizer});
  if (response.status!==200) {
    const exceeded=/\b1102\b|exceeded resource limits/i.test(await response.text());
    throw Error("MCP request "+seq+" HTTP "+response.status+(exceeded ? " (Worker resource limit)" : ""));
  }
  const {result,error}=await response.json();
  if (cloud) console.log("MCP request",seq,"elapsed",Math.round(performance.now()-start),"ms");
  assert.ok(!error && !result.isError && result.content.length===1,"Expected text-only MCP response");
  return JSON.parse(result.content[0].text);
}

function reportUsage(item) {
  if (!cloud) return;
  assert.equal(item.usage?.provider,"workers_ai");
  assert.ok(item.usage.neurons>=0);
  console.log(item.usage.cached ? "Cached" : "Workers AI",item.usage.neurons,"Neurons");
}

try {
  const imageArgs={include_ocr:true,image_index:1};
  const {ocr,images}=await read("2122980933049389144",imageArgs);
  assert.equal(images,undefined);
  assert.equal(ocr.status,"available",ocr.items[0]?.error);
  assert.ok(ocr.items[0].text.length>50);
  console.log("OCR",ocr.items[0].model,ocr.items[0].text.length,"characters");
  reportUsage(ocr.items[0]);
  if (cloud) {
    const chart=ocr.items[0].text.replace(/\s+/g," ").toLowerCase();
    for (const label of ["higher power bill","electricity price","percentage of electricity","61%"]) {
      assert.ok(chart.includes(label),"Missing chart title, axes or data labels");
    }
    const repeated=(await read("2122980933049389144",imageArgs)).ocr.items[0];
    assert.ok(repeated.text===ocr.items[0].text,"Repeated OCR differs");
    assert.equal(repeated.usage.cached,true);
    assert.equal(repeated.usage.neurons,0);
    reportUsage(repeated);
  }

  const captioned=await read("2071584779762385202",{transcribe_if_missing:true});
  assert.equal(captioned.subtitles.status,"available");
  assert.equal(captioned.transcript.status,"not_needed");
  assert.equal(captioned.transcript.usage,undefined);
  console.log("Existing captions",captioned.subtitles.cues.length,"cues");

  // Spoken narration without a public WebVTT track.
  let audio_segment=1, end=0;
  for (let n=0;n<2;n++) {
    const {transcript:s,subtitles}=await read("2012490445998129463",{transcribe_if_missing:true,audio_segment});
    assert.equal(subtitles.status,"no_track");
    assert.equal(s.transport,"hls_audio");
    assert.equal(s.status,"partial",s.error);
    assert.equal(s.start_ms,end);
    assert.ok(s.next_segment>audio_segment && s.cues.length>0);
    assert.ok(s.cues.every(c=>c.text && c.start_ms>=s.start_ms && c.end_ms>c.start_ms && c.end_ms<=s.end_ms));
    console.log("Speech",s.language,s.start_ms,s.end_ms,s.cues.length,"cues");
    reportUsage(s);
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
