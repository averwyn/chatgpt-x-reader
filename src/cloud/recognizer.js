import {infer} from "./models.js";
import {encode} from "../media.js";

const ttl=15*60*1000;
const maxBytes={"image/png":1536*1024,"image/jpeg":1536*1024,"image/webp":1536*1024,
  "audio/mp4":4224*1024,"video/mp4":8*1024*1024};

function failure(error,status=503) {
  return Response.json({error},{status});
}

function aiError(err) {
  // Workers AI errors can arrive as a numeric code or a prefixed message.
  // Never relay raw provider messages or request details to MCP clients.
  const code=String(err?.internalCode ?? err?.code ?? "")+" "+String(err?.message ?? "");
  if (/\b3036\b/.test(code)) return "quota_exhausted";
  if (/\b3040\b/.test(code)) return "busy";
  if (/\b5035\b/.test(code)) return "model_unavailable";
  if (/\b3006\b/.test(code)) return "too_large";
  return "recognition_failed";
}

// One named SQLite Durable Object per deployment. Synchronous storage reads
// and writes in a single turn protect concurrent reservations. No lock is
// held across the network call. Never persist media, digests or transcripts.
export function cloudRecognizer(ai,storage,dailyLimit,now=Date.now) {
  const limit=Number(dailyLimit);
  const enabled=!!ai && !!storage && Number.isInteger(limit) && limit>=1 && limit<=10000;
  const pending=new Map(),cache=new Map();

  async function execute(key,task,bytes,mime,language) {
    const day=Math.floor(now()/86400000);
    const previous=storage.get("budget");
    const budget=previous?.day===day ? previous : {day,used:0};
    if (budget.exhausted) return {error:"quota_exhausted"};
    // Estimate before inference, reconcile using the provider's measured
    // Neurons afterwards. Retain the reservation if usage is unknown.
    const reserve=task==="ocr" ? 120 : 80;
    if (budget.used+reserve>limit) return {error:"daily_limit"};
    storage.put("budget",{...budget,used:budget.used+reserve});

    let result;
    try {
      result=await infer(ai,task,bytes,mime,language);
    } catch (err) {
      const error=aiError(err);
      if (error==="quota_exhausted") {
        const current=storage.get("budget");
        if (current?.day===day) storage.put("budget",{...current,exhausted:true});
      }
      return {error};
    }
    const current=storage.get("budget");
    if (current?.day===day && result.neurons!==undefined) {
      storage.put("budget",{...current,used:current.used-reserve+result.neurons});
    }
    if (cache.size>=32) cache.delete(cache.keys().next().value);
    cache.set(key,{output:result.output,until:now()+ttl});
    return result;
  }

  return {enabled,async fetch(request) {
    if (!enabled) return failure("not_configured");
    const url=new URL(request.url);
    const task=url.pathname.slice(1);
    const language=url.searchParams.get("language");
    const mime=request.headers.get("content-type");
    const image=task==="ocr";
    if (request.method!=="POST" || !["ocr","asr"].includes(task) ||
        !Object.hasOwn(maxBytes,mime) || image!==mime.startsWith("image/") ||
        (language!==null && (image || !/^[a-z]{2,3}$/.test(language)))) return failure("invalid_request",400);
    if (mime==="video/mp4") {
      const ms=Number(request.headers.get("X-Media-Duration-Ms"));
      if (!Number.isSafeInteger(ms) || ms<=0) return failure("unknown_duration",400);
      if (ms>90000) return failure("too_large",413);
    }
    if (Number(request.headers.get("Content-Length"))>maxBytes[mime]) return failure("too_large",413);
    const bytes=new Uint8Array(await request.arrayBuffer());
    if (!bytes.length) return failure("invalid_request",400);
    if (bytes.length>maxBytes[mime]) return failure("too_large",413);
    const hash=await crypto.subtle.digest("SHA-256",bytes);
    const key=mime+":"+(language ?? "")+":"+encode(new Uint8Array(hash));
    const hit=cache.get(key);
    const shared=pending.get(key);
    const cached=!!shared || (hit?.until ?? 0)>now();
    let job=cached ? shared ?? hit : undefined;
    if (!job) {
      if (pending.size>=4) return failure("busy",429);
      job=execute(key,task,bytes,mime,language).finally(()=>pending.delete(key));
      pending.set(key,job);
    }
    const {output,neurons,error}=await job;
    if (error) return failure(error,["daily_limit","quota_exhausted","busy"].includes(error) ? 429 : 503);
    return Response.json({...output,usage:{provider:"workers_ai",cached,neurons:cached ? 0 : neurons}});
  }};
}
