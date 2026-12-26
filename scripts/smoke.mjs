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
assert.equal(initialized.serverInfo.version,"1.6.0");
const reader = (await call("tools/list")).tools.find(t => t.name==="read_x_post");
assert.equal(reader?.inputSchema.properties.include_thread?.type,"boolean");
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
