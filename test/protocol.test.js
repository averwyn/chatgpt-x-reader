import assert from "node:assert/strict";
import test from "node:test";
import worker from "../worker.js";
import { createReader } from "../src/reader.js";
import { xAdapter } from "../src/platforms/x.js";

function post(handler, data) {
  const body = typeof data === "string" ? data : JSON.stringify(data);
  return handler.fetch(new Request("https://test.local/mcp", {method:"POST", body}));
}

test("a second adapter registers without a transport change and does not intercept X", async () => {
  const calls = [];
  const demo = {
    platform: "example",
    toolName: "read_example_post",
    description: "Read an example fixture",
    invalidUrl: "Invalid example",
    parse(url) {
      return url === "https://example.com/note/42" ? {id:"42"} : null;
    },
    async read(target) {
      calls.push(target);
      return {status:"complete",text:"Loaded " + target.id};
    }
  };
  const service = createReader([xAdapter, demo], {name:"test",version:"0"});
  const list = await (await post(service,{jsonrpc:"2.0",id:0,method:"tools/list"})).json();
  assert.deepEqual(list.result.tools.map(t => t.name), ["read_x_post","read_example_post"]);
  const invoke = async (name,url) => {
    const response = await post(service, {
      jsonrpc:"2.0",id:"a",method:"tools/call",params:{name,arguments:{url}}
    });
    return (await response.json()).result;
  };
  const result = await invoke(demo.toolName, "https://example.com/note/42");
  assert.deepEqual(JSON.parse(result.content[0].text), {platform:"example",status:"complete",text:"Loaded 42"});
  assert.equal((await invoke(xAdapter.toolName,"https://example.com/note/42")).isError, true);
  assert.equal((await invoke(demo.toolName,"https://x.com/test/status/42")).isError,true);
  assert.deepEqual(calls,[{id:"42"}]);
  assert.throws(() => createReader([demo,demo],{}), /Duplicate/);
});

test("MCP method, endpoint, notification, and protocol errors stay compatible", async () => {
  const root = "https://test.local";
  assert.equal((await worker.fetch(new Request(root))).status,404);
  const get = await worker.fetch(new Request(root+"/mcp"));
  assert.equal(get.status,405);
  assert.equal(get.headers.get("allow"),"POST");
  const notify = await post(worker,{jsonrpc:"2.0",method:"notifications/initialized"});
  assert.equal(notify.status,202);
  const ping = await post(worker,{jsonrpc:"2.0",id:0,method:"ping"});
  assert.deepEqual(await ping.json(),{jsonrpc:"2.0",id:0,result:{}});
  for (const [msg,status,code] of [
    ["{",400,-32700],
    [{},400,-32600],
    [{jsonrpc:"2.0",id:1,method:"unknown"},200,-32601],
    [{jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"read_x_post",arguments:{url:null}}},200,-32602]
  ]) {
    const response = await post(worker,msg);
    assert.equal(response.status,status);
    assert.equal((await response.json()).error.code,code);
  }
});
