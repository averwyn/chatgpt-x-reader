// Explicit opt-in integration check. No post text, credentials or endpoint URLs are logged.
import assert from "node:assert/strict";
import worker from "../worker.js";

const endpoint = process.argv[2];
const target = new URL(endpoint ?? "http://localhost/mcp");
if (target.pathname !== "/mcp" || target.search || target.hash || target.username || target.password ||
    (target.protocol !== "https:" && !["localhost","127.0.0.1"].includes(target.hostname))) {
  throw new Error("Expected an HTTPS MCP URL or local development endpoint.");
}

let seq = 0;
async function call(method,params) {
  const request = new Request(target,{
    method:"POST",
    headers:{"Content-Type":"application/json", Accept:"application/json, text/event-stream"},
    body:JSON.stringify({jsonrpc:"2.0",id:++seq,method,params}),
    signal:AbortSignal.timeout(25000),
    redirect:"error"
  });
  const response = await (endpoint ? fetch(request) : worker.fetch(request));
  assert.equal(response.status,200, "MCP HTTP "+response.status);
  const msg = await response.json();
  assert.equal(msg.id,seq);
  assert.ok(!msg.error, "MCP error "+msg.error?.code);
  return msg.result;
}

const initialized = await call("initialize",{protocolVersion:"2025-06-18",capabilities:{},clientInfo:{name:"reader-smoke",version:"1.0.0"}});
console.log("MCP",initialized.serverInfo);
assert.equal(initialized.serverInfo.version,"1.8.0");
const reader = (await call("tools/list")).tools.find(t => t.name==="read_x_post");
for (const option of ["include_thread","include_images","include_subtitles","include_comments","include_ocr","transcribe_if_missing","estimate_transcription"]) {
  assert.equal(reader?.inputSchema.properties[option]?.type,"boolean");
}
assert.equal(reader.inputSchema.properties.subtitle_segment?.minimum,1);
assert.equal(reader.inputSchema.properties.comments_pages?.maximum,3);
assert.deepEqual(reader.inputSchema.properties.speech_mode?.enum,["standard","economy"]);
assert.equal(reader.inputSchema.properties.vad?.default,false);
const cases = [
  ["thedankoe","2010751592346030461",30000],
  ["mattshumer_","2021256989876109403",25000],
  ["XDevelopers","1228393702244134912"],
  ["jack","20"]
];
for (const [user,id,minArticleLength] of cases) {
  const result = await call("tools/call",{name:"read_x_post",arguments:{url:"https://x.com/"+user+"/status/"+id}});
  const data = JSON.parse(result.content[0].text);
  console.log({id,source:data.source,status:data.status,articleChars:data.article?.length,
    textChars:data.text?.length,blocks:data.article_block_count,media:data.media?.length,errors:data.upstream_errors});
  if (result.isError || data.status !== "complete") {process.exitCode=1; continue;}
  assert.equal(data.author.toLowerCase(),user.toLowerCase());
  assert.equal(data.url,"https://x.com/i/status/"+id);
  if (minArticleLength) {
    assert.ok(data.article?.length > minArticleLength && !!data.title && !!data.cover);
    const reference = await fetch("https://api.fxtwitter.com/2/status/"+id,{signal:AbortSignal.timeout(13000)});
    assert.ok(reference.ok,"Reference lookup failed: HTTP "+reference.status);
    const source = (await reference.json()).status;
    assert.equal(source.id,id);
    const article = source.article;
    assert.equal(data.article_block_count,article.content.blocks.length);
    assert.equal(data.title,article.title);
    assert.equal(data.cover,article.cover_media.media_info.original_img_url);
    for (const item of article.media_entities ?? []) {
      const image = item.media_info.original_img_url;
      assert.ok(data.media.includes(image) && data.article.includes(image),"Missing article image");
    }
    const paragraphs = article.content.blocks.map(b=>b.text.trim()).filter(Boolean);
    const plain = data.article.replace(/^> /gm,"").replace(/\[([^\]]+)\]\(https?:\/\/[^\s)]+\)/g,"$1");
    let offset = 0;
    for (const paragraph of paragraphs) {
      const index = plain.indexOf(paragraph,offset);
      assert.ok(index >= 0,"Missing or reordered paragraph after position "+offset);
      offset = index + paragraph.length;
    }
    console.log("Verified",paragraphs.length,"nonempty blocks in order, including first and last.");
  } else {
    assert.ok(data.text.length >= 20);
  }
}

// Use real threads with a known root and tail. Validate both directions
// around a middle post, and a reply that quotes a different target.
for (const [user,id,before,after,first,last] of [
  ["gro_tsen","1586032274130104325",2,3,"1586032269877444608","1586032279943610369"],
  ["jakemor","1549281861687451648",0,30,"1549281861687451648","1549281885112647680"],
  ["Ignacio41586970","2122980933049389144",0,0,"2122980933049389144","2122980933049389144"]
]) {
  const result = await call("tools/call",{name:"read_x_post",arguments:{
    url:"https://x.com/"+user+"/status/"+id,include_thread:true
  }});
  const data = JSON.parse(result.content[0].text);
  const ctx = data.thread;
  console.log({id,source:data.source,status:ctx?.status,before:ctx?.before.length,after:ctx?.after.length,
    quote:data.quote?.id,replyTo:data.reply_to?.id,errors:data.upstream_errors});
  if (result.isError || !ctx || ctx.status==="unavailable") {process.exitCode=1; continue;}
  assert.equal(data.url,"https://x.com/i/status/"+id);
  assert.equal(ctx.before.length,before);
  assert.equal(ctx.after.length,after);
  const sequence = [...ctx.before,{id,author:data.author},...ctx.after];
  assert.equal(sequence[0].id,first);
  assert.equal(sequence.at(-1).id,last);
  assert.equal(new Set(sequence.map(p=>p.id)).size,sequence.length);
  assert.ok(sequence.every(p=>p.author.toLowerCase()===user.toLowerCase()));
  if (id==="2122980933049389144") {
    assert.equal(data.quote?.id,"2108952286030356925");
    assert.equal(data.reply_to?.id,"2122925042400895056");
    assert.ok(data.quote.text && data.reply_to.text);
  }
}

async function extra(id,options) {
  const result = await call("tools/call",{name:"read_x_post",arguments:{url:"https://x.com/i/status/"+id,...options}});
  const data = JSON.parse(result.content[0].text);
  assert.ok(!result.isError && data.status==="complete",id+" failed: "+data.status);
  return {...data,blocks:result.content.slice(1)};
}

for (const [id,count] of [["2122980933049389144",1],["2010751592346030461",3]]) {
  const {images,blocks} = await extra(id,{include_images:true});
  console.log({id,images:images?.status,attached:blocks.length});
  assert.equal(images.status,"available");
  assert.equal(blocks.length,count);
  assert.equal(images.items.length,count);
  if (count===3) {
    assert.deepEqual(images.items.map(item=>item.kind),["article","article","cover"]);
    assert.ok(images.items[0].article_block<images.items[1].article_block);
  }
  for (const [index,block] of blocks.entries()) {
    assert.equal(images.items[index].content_index,index+1);
    assert.equal(block.type,"image");
    assert.equal(block.mimeType,"image/jpeg");
    const jpg = Buffer.from(block.data,"base64");
    assert.ok(jpg.length>1000 && jpg.length<=512*1024);
    assert.equal(jpg.readUInt16BE(0),0xffd8);
    assert.equal(jpg.readUInt16BE(jpg.length-2),0xffd9);
  }
}

{
  const id="1598036699795591168";
  const {images,blocks,media_details} = await extra(id,{
    url:"https://x.com/i/status/"+id+"/photo/2",include_images:true
  });
  assert.equal(images.status,"available");
  assert.equal(images.items[0].index,2);
  assert.equal(images.items[0].url,media_details[1].url);
  assert.equal(images.items[0].size,"large");
  assert.equal(blocks.length,1);
  assert.equal(blocks[0].type,"image");
  console.log({id,selected:images.items[0].index,size:images.items[0].size});
}

for (const [id,lang,count,start,end] of [
  ["2071584779762385202","en",33,0,47700],["1471132956517355528","nl-NL",9,330,55040],
  ["1758192957386342435",undefined,0]
]) {
  const {subtitles:s} = await extra(id,{include_subtitles:true});
  console.log({id,subtitles:s?.status,language:s?.language,cues:s?.cues.length});
  assert.equal(s.status,count ? "available" : "no_track");
  assert.equal(s.language,lang);
  assert.equal(s.cues.length,count);
  assert.equal(s.cues[0]?.start_ms,start);
  assert.equal(s.cues.at(-1)?.end_ms,end);
  assert.ok(s.cues.every(c=>c.text && c.end_ms>c.start_ms));
}

{
  const {transcript:t}=await extra("2012490445998129463",{estimate_transcription:true,
    speech_mode:"economy",audio_start_seconds:96,audio_end_seconds:192});
  assert.equal(t.status,"estimated");
  assert.equal(t.usage,undefined);
  assert.equal(t.plan.start_ms,96000);
  assert.equal(t.plan.end_ms,192000);
  assert.equal(t.plan.estimated_neurons,65.824);
  assert.equal(t.plan.estimated_budget_neurons,67.882);
  console.log("96s speech quote",t.plan.estimated_neurons,"Neurons, no inference");
}

{
  const id="1586032274130104325";
  const {thread,comments} = await extra(id,{include_thread:true,include_comments:true});
  assert.equal(thread.after.length,3);
  assert.ok(comments.excluded_self_posts>=3);
  assert.ok(!comments.items.some(p=>thread.after.some(t=>t.id===p.id)));
  console.log({id,continuations:thread.after.length,excluded:comments.excluded_self_posts});
}

for (const [id,comments_sort] of [["1228393702244134912","likes"],["1598014522098208769","recency"]]) {
  const options = {include_comments:true,comments_sort,comments_limit:10};
  const {comments:c} = await extra(id,options);
  console.log({id,comments:c?.status,sort:c?.sort,count:c?.items.length,more:!!c?.next_cursor});
  assert.equal(c.status,"sample");
  assert.equal(c.sort,comments_sort);
  assert.equal(c.items.length,10);
  assert.equal(new Set(c.items.map(item=>item.id)).size,c.items.length);
  assert.ok(c.items.every(item=>item.id!==id && (item.depth>1 || item.parent_id===id)));
  assert.ok(c.next_cursor);
  const {comments:next} = await extra(id,{...options,comments_cursor:c.next_cursor});
  assert.ok(next.items.length && next.items.some(item=>!c.items.find(p=>p.id===item.id)));
}
