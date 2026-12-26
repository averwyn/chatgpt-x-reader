import assert from "node:assert/strict";
import test from "node:test";
import worker from "../worker.js";

const url = "https://x.com/alice/status/42";
const post = (id, parent, name = "alice") => ({
  id, text:"Text " + id, author:{id:name === "alice" ? "10" : "20",screen_name:name},
  replying_to:parent ? {screen_name:name,status:parent} : null
});

async function tool(method, params) {
  const r = await worker.fetch(new Request("https://example.test/mcp",{
    method:"POST",body:JSON.stringify({id:1,jsonrpc:"2.0",method,params})
  }));
  return r.json();
}

function fixture(t, routes) {
  const calls = [];
  t.mock.method(globalThis,"fetch",async endpoint => {
    const path = new URL(endpoint).pathname;
    calls.push(path);
    return routes[path] ? Response.json(routes[path]) : new Response(null,{status:503});
  });
  return {
    calls,
    async read(options = {}) {
      const {result,error} = await tool("tools/call",{name:"read_x_post",arguments:{url,...options}});
      return error ?? JSON.parse(result.content[0].text);
    }
  };
}

test("include_thread is optional and rejects accidental string booleans",async t=>{
  const tools = (await tool("tools/list")).result.tools;
  assert.equal(tools[0].inputSchema.properties.include_thread?.type,"boolean");
  const f = fixture(t,{});
  assert.equal((await f.read({include_thread:"false"})).code,-32602);
  assert.equal(f.calls.length,0);
});

test("default request keeps quotes, media descriptions and parent distinct without extra I/O",async t=>{
  const main = post("42","41");
  main.quote = {...post("778",null,"bob"),quote:post("123")};
  main.media = {all:[{url:"https://pbs.twimg.com/a.jpg",type:"photo",altText:"A diagram"}]};
  const f = fixture(t,{"/2/status/42":{status:main}});
  const body = await f.read();
  assert.equal(body.text,"Text 42");
  assert.equal(body.quote.author,"bob");
  assert.equal(body.quote.text,"Text 778");
  assert.equal(body.quote.url,"https://x.com/i/status/778");
  assert.equal(body.quote.quote,undefined);
  assert.equal(body.reply_to.url,"https://x.com/i/status/41");
  assert.equal(body.media_details[0].alt,"A diagram");
  assert.deepEqual(body.media,["https://pbs.twimg.com/a.jpg"]);
  assert.equal(body.thread,undefined);
  assert.deepEqual(f.calls,["/2/status/42"]);
});

test("ordered context follows only connected self-replies and never repeats the focus",async t=>{
  const anchor = post("42","41");
  const f = fixture(t,{"/2/thread/42":{
    status:anchor,thread:[post("45","44"),post("44","42"),post("46","42","bob"),
      post("41","40"),anchor,post("44","42"),post("40")]
  }});
  const body = await f.read({include_thread:true});
  assert.deepEqual(body.thread.before.map(p=>p.id),["40","41"]);
  assert.deepEqual(body.thread.after.map(p=>p.id),["44","45"]);
  assert.equal(body.thread.status,"available");
  assert.deepEqual(f.calls,["/2/thread/42"]);
});

test("a different author's parent is kept out of the author's sequence",async t=>{
  const main = post("42","41");
  main.replying_to.screen_name = "bob";
  const f = fixture(t,{"/2/thread/42":{status:main,thread:[post("41",null,"bob"),main]}});
  const body = await f.read({include_thread:true});
  assert.equal(body.reply_to.author,"bob");
  assert.equal(body.reply_to.text,"Text 41");
  assert.equal(body.thread.before.length,0);
  assert.equal(body.thread.after.length,0);
  assert.equal(body.thread.status,"single");
});

test("ambiguous successors and unlinked content cannot be asserted as a thread",async t=>{
  const anchor=post("42");
  const f=fixture(t,{"/2/thread/42":{status:anchor,thread:[anchor,post("43","42"),post("44","42"),post("45","119")]}});
  const body=await f.read({include_thread:true});
  assert.equal(body.thread.status,"partial");
  assert.deepEqual(body.thread.after,[]);
  assert.equal(body.status,"complete");
});

test("a missing or mismatched thread falls back to the original single-post path",async t=>{
  const f = fixture(t,{
    "/2/thread/42":{status:post("88"),thread:[post("88")]},
    "/2/status/42":{status:post("42")}
  });
  const body = await f.read({include_thread:true});
  assert.equal(body.status,"complete");
  assert.equal(body.text,"Text 42");
  assert.equal(body.thread.status,"unavailable");
  assert.deepEqual(f.calls,["/2/thread/42","/2/status/42"]);
});

test("shared text permits one direct X link, not ambiguous links or third-party redirects",async t=>{
  const f = fixture(t,{"/2/status/42":{status:post("42")}});
  assert.equal((await f.read({url:"分享这篇文章：「"+url+"/photo/1?s=20」。"})).text,"Text 42");
  for (const value of [url+" "+url, "https://example.org/?next="+url, "text https://x.com.invalid/a/status/42"]) {
    assert.equal((await f.read({url:value})).status,"unavailable");
  }
  assert.equal(f.calls.length,1);
});

test("context has finite size and signals omissions without clipping the requested post",async t=>{
  const anchor=post("42");
  anchor.text="甲".repeat(30000);
  const replies=Array.from({length:100},(_,i)=>({...post(String(i+43),String(i+42)),text:"乙".repeat(1500)}));
  const f=fixture(t,{"/2/thread/42":{status:anchor,thread:[anchor,...replies]}});
  const body=await f.read({include_thread:true});
  assert.equal(body.text,anchor.text);
  assert.equal(body.thread.status,"partial");
  assert.ok(body.thread.after.length>0 && body.thread.after.length<100);
  assert.ok(JSON.stringify(body.thread).length<30000);
});

test("a link-only quote is marked unavailable and cannot supply a post body",async t=>{
  const main = post("42");
  main.quote = {...post("400"),text:"https://t.co/abc"};
  const f=fixture(t,{"/2/status/42":{status:main}});
  const body=await f.read();
  assert.equal(body.quote.unavailable,true);
  assert.equal(body.quote.id,"400");
  assert.equal(body.text,"Text 42");
});

test("a malformed optional media list does not hide the body",async t=>{
  const f=fixture(t,{"/2/status/42":{status:{...post("42"),media:{all:[null]},media_extended:{}}}});
  const body=await f.read();
  assert.equal(body.text,"Text 42");
  assert.deepEqual(body.media,[]);
});

test("cyclic reply references terminate with a partial result",async t=>{
  const main=post("42","43");
  const f=fixture(t,{"/2/thread/42":{status:main,thread:[main,post("43","42")]}});
  const body=await f.read({include_thread:true});
  assert.equal(body.thread.status,"partial");
  assert.equal(body.thread.before.length+body.thread.after.length,1);
});
