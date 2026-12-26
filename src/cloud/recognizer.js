import {infer,UnreliableTranscript} from "./models.js";
import {ocrReserve,speechCost,speechReserve} from "./pricing.js";
import {speechWindows} from "./speech-cache.js";
import {filterSilence,restoreTiming,spliceTimes} from "./aac.js";
import {encode} from "../media.js";

const ttl=15*60*1000;
const maxBytes={"image/png":1536*1024,"image/jpeg":1536*1024,"image/webp":1536*1024,
  "audio/mp4":4224*1024,"video/mp4":8*1024*1024};

function failure(error,status=503) {
  return Response.json({error},{status});
}

function aiError(err) {
  if (err instanceof UnreliableTranscript) return "unreliable_transcript";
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
export function cloudRecognizer(ai,storage,dailyLimit,now=Date.now,detect) {
  const limit=Number(dailyLimit);
  const enabled=!!ai && !!storage && Number.isInteger(limit) && limit>=1 && limit<=10000;
  const pending=new Map(),cache=new Map();

  function remember(key,entry) {
    if (cache.size>=32) cache.delete(cache.keys().next().value);
    cache.set(key,{...entry,until:now()+ttl});
  }

  async function execute(key,task,bytes,mime,language,mode,ms,filter,useVad) {
    // Do this before reserving Neurons. The raw bytes and original clock
    // identify the cached result, even when the model hears a shorter clip.
    const edit=filter && ms ? filterSilence(bytes,mime,ms,useVad && detect,mode==="standard") : undefined;
    const audio=edit?.silence ? edit : undefined;
    const vad=useVad ? edit?.vad ?? {status:audio && !audio.silence.retained_ms ? "silent" : "unavailable"} : undefined;
    const retained=audio?.silence.retained_ms ?? ms;
    if (audio && !retained) {
      const output={duration_ms:ms,cues:[],silence:audio.silence,vad};
      remember(key,{output});
      return {output,neurons:0};
    }
    const day=Math.floor(now()/86400000);
    const previous=storage.get("budget");
    const budget=previous?.day===day ? previous : {day,used:0};
    if (budget.exhausted) return {error:"quota_exhausted"};
    // Estimate before inference, reconcile using the provider's measured
    // Neurons afterwards. Retain the reservation if usage is unknown.
    // Only the validated HLS playlist gives us a bounded fragment window.
    // Keep the previous allowance for legacy calls and whole MP4 files.
    const reserve=task==="ocr" ? ocrReserve :
      mime==="audio/mp4" && ms ? speechReserve(retained,mode) : 80;
    const used=Math.round((budget.used+reserve)*1000)/1000;
    if (used>limit) return {error:"daily_limit"};
    storage.put("budget",{...budget,used});

    let result;
    try {
      const seams=audio && mode==="economy" ? spliceTimes(audio.silence) : [];
      result=await infer(ai,task,edit?.bytes ?? bytes,mime,language,mode,retained,seams);
    } catch (err) {
      const error=aiError(err);
      if (error==="quota_exhausted") {
        const current=storage.get("budget");
        if (current?.day===day) storage.put("budget",{...current,exhausted:true});
      }
      // Replaying a rejected clip should not repeatedly pay for the same
      // hallucination. Do not cache network failures or account errors.
      if (error==="unreliable_transcript") remember(key,{error});
      return {error};
    }
    const current=storage.get("budget");
    if (current?.day===day && result.neurons!==undefined) {
      storage.put("budget",{...current,used:Math.round((current.used-reserve+result.neurons)*1000)/1000});
    }
    if (audio) {
      try {result.output=restoreTiming(result.output,audio.silence);}
      catch {return {error:"recognition_failed"};}
    }
    if (vad) result.output.vad=vad;
    remember(key,{output:result.output});
    return {...result,reserve};
  }

  return {enabled,supportsEconomy:true,readSpeechWindow:speechWindows(now),async fetch(request) {
    if (!enabled) return failure("not_configured");
    const url=new URL(request.url);
    const task=url.pathname.slice(1);
    const language=url.searchParams.get("language");
    const mime=request.headers.get("content-type");
    const image=task==="ocr";
    const mode=url.searchParams.get("mode") ?? "standard";
    const compact=mode==="economy";
    if (request.method!=="POST" || !["ocr","asr"].includes(task) ||
        !Object.hasOwn(maxBytes,mime) || image!==mime.startsWith("image/") ||
        (!compact && mode!=="standard") || (compact && (mime!=="audio/mp4" || language!==null)) ||
        (language!==null && (image || !/^[a-z]{2,3}$/.test(language)))) return failure("invalid_request",400);
    const duration=request.headers.get("X-Media-Duration-Ms");
    const ms=Number(duration);
    if (!image && (mime==="video/mp4" || compact || duration!==null)) {
      if (!Number.isSafeInteger(ms) || ms<=0) return failure("unknown_duration",400);
      if (ms>(mime==="video/mp4" ? 90000 : 60000)) return failure("too_large",413);
    }
    // The original Whisper binding expands input into a JSON number array.
    const cap=compact ? 1024*1024 : maxBytes[mime];
    if (Number(request.headers.get("Content-Length"))>cap) return failure("too_large",413);
    const bytes=new Uint8Array(await request.arrayBuffer());
    if (!bytes.length) return failure("invalid_request",400);
    if (bytes.length>cap) return failure("too_large",413);
    const hash=await crypto.subtle.digest("SHA-256",bytes);
    const filter=!image && url.searchParams.get("skip_silence")!=="false";
    const useVad=filter && mime==="audio/mp4" && url.searchParams.get("vad")==="true";
    const key=[mime,language,mode,image ? "" : ms,filter,useVad,encode(new Uint8Array(hash))].join(":");
    const hit=cache.get(key);
    const shared=pending.get(key);
    const cached=!!shared || (hit?.until ?? 0)>now();
    let job=cached ? shared ?? hit : undefined;
    if (!job) {
      if (pending.size>=4) return failure("busy",429);
      job=execute(key,task,bytes,mime,language,mode,ms,filter,useVad).finally(()=>pending.delete(key));
      pending.set(key,job);
    }
    const {output,neurons,error,reserve}=await job;
    if (error) return failure(error,["daily_limit","quota_exhausted","busy"].includes(error) ? 429 : 503);
    const usage={provider:"workers_ai",cached,neurons:cached ? 0 : neurons};
    if (!cached && !image && ms && neurons===undefined) {
      usage.estimated_neurons=speechCost(output.silence?.retained_ms ?? ms,mode);
      usage.reserved_neurons=reserve;
    }
    return Response.json({...output,usage});
  }};
}
