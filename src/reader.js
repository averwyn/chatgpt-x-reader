// An adapter owns one platform's URL validation and content retrieval.
// parse(url, args) returns a safe, normalized target or null. read(target) must
// never pass an arbitrary client-supplied URL to the network.
export function createReader(adapters, serverInfo) {
  const tools = adapters.map(({toolName, description, options}) => ({
    name: toolName,
    description,
    inputSchema: {type:"object", properties:{...options,url:{type:"string"}}, required:["url"]},
    annotations: {readOnlyHint:true, destructiveHint:false, openWorldHint:true}
  }));
  const byTool = new Map(adapters.map(adapter => [adapter.toolName, adapter]));
  if (byTool.size !== adapters.length) throw new Error("Duplicate reader tool");
  const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];

  return {
    async fetch(request, env = {}) {
      if (new URL(request.url).pathname !== "/mcp") return new Response("Not found", {status:404});
      if (request.method !== "POST") return new Response(null, {status:405, headers:{Allow:"POST"}});
      let msg;
      const fail = (code, message, status = 200) => Response.json(
        {jsonrpc:"2.0", id:msg?.id ?? null, error:{code,message}}, {status}
      );
      try { msg = await request.json(); } catch { return fail(-32700, "Parse error", 400); }
      if (msg?.jsonrpc !== "2.0" || typeof msg.method !== "string") return fail(-32600, "Invalid request", 400);
      if (!("id" in msg)) return new Response(null, {status:202});

      let result;
      switch (msg.method) {
        case "initialize": {
          const version = msg.params?.protocolVersion;
          result = {protocolVersion:versions.includes(version) ? version : versions[0], serverInfo, capabilities:{tools:{}}};
          break;
        }
        case "ping": result = {}; break;
        case "tools/list": result = {tools}; break;
        case "tools/call": {
          const adapter = byTool.get(msg.params?.name);
          const args = msg.params?.arguments;
          if (!adapter || typeof args?.url !== "string" || (adapter.validate && !adapter.validate(args))) {
            return fail(-32602, "Invalid tool or arguments");
          }
          let data;
          try {
            const target = adapter.parse(args.url.trim(),args);
            // Forward the completed MCP response directly, including large
            // image blocks. Only the public cloud entry injects this hook.
            if (target && typeof env.offload==="function" && adapter.needsCompute?.(target)) {
              return await env.offload(msg.id,adapter,args);
            }
            data = target ? await adapter.read(target,env) : {status:"unavailable", coverage:adapter.invalidUrl};
          } catch {
            data = {status:"unavailable", coverage:"读取失败，未取得可验证的正文。"};
          }
          // Keep JSON in the first block. Binary content belongs only in its
          // own MCP block, so it is not duplicated in the model's text.
          const {contentBlocks = [], ...payload} = data;
          const text = JSON.stringify({...payload, platform:adapter.platform});
          result = {content:[{type:"text",text}, ...contentBlocks]};
          if (data.status === "unavailable") result.isError = true;
          break;
        }
        default: return fail(-32601, "Method not found");
      }
      return Response.json({jsonrpc:"2.0", id:msg.id, result});
    }
  };
}
