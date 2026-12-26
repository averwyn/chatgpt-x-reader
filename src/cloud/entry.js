import reader from "../../worker.js";
import {cloudRecognizer} from "./recognizer.js";

// Route only validated tool calls. Forward a fresh internal request with the
// documented arguments, never the public request's cookies, headers or _meta.
export function cloudFetch(request,env) {
  if (!env.RECOGNIZER) return reader.fetch(request);
  return reader.fetch(request,{async offload(id,adapter,args) {
    const options={url:args.url};
    for (const key of Object.keys(adapter.options ?? {})) {
      if (Object.hasOwn(args,key)) options[key]=args[key];
    }
    const internal=new Request("https://recognizer.internal/mcp",{
      method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({jsonrpc:"2.0",id,method:"tools/call",
        params:{name:adapter.toolName,arguments:options}})
    });
    const response=await env.RECOGNIZER.getByName("x-reader").fetch(internal);
    if (!response.ok) throw Error("Read service unavailable");
    return response;
  }});
}

// The same named object owns the daily ledger and the whole media pipeline.
// Local calls to the recognizer don't cross another Durable Object boundary.
export function objectHandler(ai,storage,dailyLimit,detect) {
  const service=cloudRecognizer(ai,storage,dailyLimit,Date.now,detect);
  const binding=service.enabled ? {...service,parallelImages:true} : undefined;
  return {fetch(request) {
    if (new URL(request.url).pathname==="/mcp") {
      return reader.fetch(request,{RECOGNIZER:binding});
    }
    // Keep the private v1.7.0 media binding compatible during rollout.
    return service.fetch(request);
  }};
}
