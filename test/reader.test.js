import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";

const id = "2010751592346030461";
const postUrl = "https://x.com/example/status/" + id;
const v2 = "api.fxtwitter.com/2/status/" + id;
const v1 = "api.fxtwitter.com/i/status/" + id;
const embed = "publish.twitter.com/oembed";
const link = "https://t.co/example";

async function rpc(method, params, handler = worker) {
  const req = new Request("https://reader.test/mcp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 42, method, params })
  });
  const response = await handler.fetch(req);
  assert.equal(response.status, 200);
  const msg = await response.json();
  assert.equal(msg.id, 42);
  return msg;
}

async function run(t, replies, url = postUrl) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (endpoint, options) => {
    const u = new URL(endpoint);
    const key = u.host + u.pathname;
    calls.push({key, url:u, options});
    const mock = replies[key] ?? 503;
    if (mock instanceof Error) throw mock;
    if (typeof mock === "number") return new Response(null, {status: mock});
    if (typeof mock === "string") return new Response(mock);
    return Response.json(mock);
  });
  const {result} = await rpc("tools/call", {name:"read_x_post", arguments:{url}});
  const raw = result.content[0].text;
  return {calls, error:!!result.isError, body:raw.startsWith("{") ? JSON.parse(raw) : raw};
}

const sampleArticle = () => ({
  title: "Long read",
  cover_media:{media_info:{original_img_url:"https://pbs.twimg.com/cover.jpg"}},
  media_entities:[{media_id:"404",media_info:{original_img_url:"https://pbs.twimg.com/figure.jpg"}}],
  content:{
    blocks:[
      {type:"header-two",text:"Section"},
      {type:"unstyled",text:"A source.",entityRanges:[{key:0,offset:2,length:6}]},
      {type:"ordered-list-item",text:"First"},
      {type:"ordered-list-item",text:"Second"},
      {type:"blockquote",text:"Quoted"},
      {type:"atomic",text:" ",entityRanges:[{key:1,length:1,offset:0}]},
      {type:"atomic",text:" ",entityRanges:[{key:2,length:1,offset:0}]},
      {type:"unstyled",text:"Last line."}
    ],
    entityMap:[
      {key:"1",value:{type:"MEDIA",data:{mediaItems:[{mediaId:"404"}]}}},
      {key:"0",value:{type:"LINK",data:{url:"https://example.com/ref"}}},
      {key:"2",value:{type:"DIVIDER",data:{}}}
    ]
  }
});

test("an oEmbed with only a t.co link after failures cannot pass as a read", async t => {
  const {error,body} = await run(t,{
    [v2]:401, [v1]:401, ["api.vxtwitter.com/i/status/"+id]:403,
    "api.microlink.io/":429, "cdn.syndication.twimg.com/tweet-result":400,
    [embed]:{url:postUrl, author_name:"A",html:'<blockquote><p><a href="'+link+'">'+link+'</a></p> — Author <a href="'+postUrl+'">Date</a></blockquote>'}
  });
  assert.equal(error,true);
  assert.equal(body.status,"unavailable");
  assert.match(body.coverage,/正文/);
  assert.ok(body.upstream_errors.some(x=>x.includes("401")));
});

test("v2 returns a structured article including the final paragraph, links, and media",async t=>{
  const {body,error,calls} = await run(t,{
    [v2]:{code:200,status:{id,author:{screen_name:"example"},text:"",article:sampleArticle()}}
  });
  assert.equal(error,false);
  assert.equal(body.status,"complete");
  assert.equal(body.author,"example");
  assert.equal(body.platform,"x");
  assert.equal(body.title,"Long read");
  assert.equal(body.article_block_count,8);
  assert.match(body.article,/## Section/);
  assert.ok(body.article.includes("[source](https://example.com/ref)"));
  assert.match(body.article,/1\. First\n2\. Second/);
  assert.match(body.article,/> Quoted/);
  assert.ok(body.article.includes("https://pbs.twimg.com/figure.jpg"));
  assert.match(body.article,/---[\s\S]*Last line\.$/);
  assert.ok(body.media.includes("https://pbs.twimg.com/figure.jpg"));
  assert.equal(body.cover,"https://pbs.twimg.com/cover.jpg");
  assert.equal(calls.length,1);
});

test("a link and empty blocks must not suppress a later full article",async t=>{
  const {body,error} = await run(t,{
    [v2]:{status:{id,text:link,article:{content:{blocks:[{text:""},{text:" "}]}}}},
    [v1]:{tweet:{id,text:"",article:sampleArticle()}}
  });
  assert.equal(error,false);
  assert.equal(body.status,"complete");
  assert.match(body.article,/Last line/);
});

test("article metadata alone cannot establish completeness even if a teaser is present",async t=>{
  const {body} = await run(t,{[v2]:{status:{id,text:"Short teaser",article:{title:"An article",preview_text:"Only a preview"}}}});
  assert.equal(body.status,"partial");
  assert.match(body.coverage,/完整|截断/);
});

test("wrong IDs are discarded, verified Vx content still works",async t=>{
  const {body} = await run(t,{
    [v2]:{status:{id:"999",text:"wrong"}},[v1]:{tweet:{id:"999",text:"wrong"}},
    ["api.vxtwitter.com/i/status/"+id]:{tweetID:id,text:"right",user_screen_name:"person"}
  });
  assert.equal(body.text,"right");
  assert.equal(body.author,"person");
  assert.equal(body.provider,"api.vxtwitter.com");
});

test("only real content counts in an embedded paragraph",async t=>{
  const {body,error} = await run(t,{[embed]:{url:postUrl,html:"<blockquote><p>First &amp; next<br>last</p> — Name</blockquote>"}});
  assert.equal(error,false);
  assert.equal(body.status,"preview");
  assert.equal(body.text,"First & next\nlast");
});

test("media-only post preserves the URL without implying text was read",async t=>{
  const {body} = await run(t,{[v2]:{status:{id,media:{all:[{url:"https://pbs.twimg.com/photo"}]}}}});
  assert.equal(body.status,"media_only");
  assert.deepEqual(body.media,["https://pbs.twimg.com/photo"]);
});

test("post photo URL, mobile domain and share parameters are normalized",async t=>{
  const {body,calls} = await run(t,{[v2]:{status:{id,text:"hello"}}},
    "https://mobile.twitter.com/example/status/"+id+"/photo/1?s=20&t=secret");
  assert.equal(body.text,"hello");
  assert.equal(calls[0].key,v2);
  assert.equal(calls[0].url.search,"");
});

test("invalid domains and unimplemented platforms do not trigger any upstream call",async t=>{
  for (const url of ["https://x.com.invalid/user/status/12","https://www.reddit.com/r/test/comments/a", "https://x.com/user/status/1/other", "https://bad@x.com/user/status/1"]) {
    const result = await run(t,{},url);
    assert.ok(result.error);
    assert.equal(result.calls.length,0);
  }
});

test("the legacy MCP name is preserved, with no dummy platforms advertised",async()=>{
  const init = await rpc("initialize",{protocolVersion:"2025-06-18"});
  assert.equal(init.result.serverInfo.version,"1.7.0-dev");
  assert.equal(init.result.protocolVersion,"2025-06-18");
  assert.deepEqual((await rpc("tools/list")).result.tools.map(t=>t.name),["read_x_post"]);
  assert.equal((await rpc("tools/call",{name:"read_reddit_post",arguments:{url:postUrl}})).error.code,-32602);
});

test("a CDN excerpt is preferred over a shorter page description but stays a preview", async t => {
  const {body,calls} = await run(t,{
    [v2]:new Error("connection failed"),
    [v1]:{code:401,tweet:{id,text:"do not return this"}},
    "api.microlink.io/":{status:"success",data:{url:postUrl,description:"intro"}},
    "cdn.syndication.twimg.com/tweet-result":{id_str:id,text:"a longer excerpt from the post"}
  },postUrl+"/video/1?t=tracking-secret");
  assert.equal(body.text,"a longer excerpt from the post");
  assert.equal(body.status,"preview");
  assert.ok(calls.every(c=>!c.url.href.includes("tracking-secret")));
  assert.ok(calls.every(c=>c.options.redirect==="manual" && c.options.signal));
});

test("the Jina fallback verifies the wrapped status ID and parses the article",async t=>{
  const {body} = await run(t,{
    [v2]:403,[v1]:401,
    ["r.jina.ai/https://api.fxtwitter.com/2/status/"+id]:
      "Title: test\nMarkdown Content:\n"+JSON.stringify({status:{id,article:sampleArticle()}})
  });
  assert.equal(body.source,"jina");
  assert.equal(body.status,"complete");
  assert.ok(body.article.endsWith("Last line."));
});

test("blank articles, mismatched embed URLs and redirects are all unusable",async t=>{
  const {body,error} = await run(t,{
    [v2]:{status:{id,article:{content:{blocks:[{text:" "},{text:"\n"}]}}}},
    [v1]:302,
    "api.microlink.io/":{status:"success",data:{url:postUrl+"1",description:"other"}},
    [embed]:{url:"https://example.org/status/"+id,html:"<p>wrong post</p>"}
  });
  assert.ok(error);
  assert.equal(body.status,"unavailable");
  assert.equal(body.article,undefined);
  assert.equal(body.text,undefined);
});

test("full length content survives MCP JSON serialization",async t=>{
  const blocks = Array.from({length:350},(_,i)=>({type:"unstyled",text:"段落"+i+"."+"文".repeat(140)}));
  const {body} = await run(t,{[v2]:{status:{id,article:{content:{blocks}}}}});
  assert.equal(body.status,"complete");
  assert.equal(body.article,blocks.map(b=>b.text).join("\n\n"));
});
