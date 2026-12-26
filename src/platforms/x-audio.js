import {assetUrl,download} from "./x-assets.js";
import {recognize,recognitionErrors} from "../recognition.js";
import {durationToleranceMs,speechCost,speechReserve} from "../cloud/pricing.js";

const origin = "https://video.twimg.com";
const MiB = 1024*1024;
const coverage = {
  not_configured:"当前服务未启用语音转写。", no_audio:"未取得可用的音轨。",
  no_speech:"本段未检测到可转写的语音。", out_of_range:"音频片段或指定时间超出范围。",
  unavailable:"音频读取或转写失败，未使用帖子文字代替。", too_large:"媒体超过本次转写限制。",
  estimated:"仅估算所选范围首次转写的 Workers AI 用量，未下载音频。起止时间按完整音频片段对齐。",
  unsupported:"时间选段需要独立 HLS 音轨，低价模式还需要云端识别。未转写。",
  available:"以下内容为自动语音转写，可能存在听写错误。",
  partial:"仅转写了部分音频。若有 next_segment，可用 audio_segment 继续。"
};

function segmentUrl(file,base,extension) {
  const url = assetUrl(file,origin,base);
  if (!url?.pathname.endsWith(extension)) throw Error("Unsupported audio file");
  return url;
}

// X publishes AAC in an initialization MP4 followed by ordered fMP4 fragments.
// Reject unsupported layouts rather than silently splicing disjoint audio.
async function playlist(track,master,signal) {
  const url = segmentUrl(track.uri,master,".m3u8");
  const {bytes} = await download(url,signal,512*1024);
  const text = new TextDecoder().decode(bytes).replace(/\r/g,"");
  if (!text.startsWith("#EXTM3U") || !text.includes("#EXT-X-ENDLIST") ||
      /#EXT-X-(?:KEY|BYTERANGE|DISCONTINUITY|GAP|SESSION-KEY)/.test(text)) throw Error("Unsupported audio");
  const files=[];
  let init, duration, elapsed=0;
  for (const line of text.split("\n").map(l=>l.trim())) {
    if (line.startsWith("#EXT-X-MAP:")) {
      if (init || files.length || line.includes("BYTERANGE")) throw Error("Invalid map");
      init = segmentUrl(/URI="([^"]+)"/.exec(line)?.[1],url,".mp4");
    } else if (line.startsWith("#EXTINF:")) {
      if (duration!==undefined) throw Error("Missing fragment");
      duration=Number(line.slice(8).split(",")[0]);
    } else if (line && !line.startsWith("#")) {
      if (!init || !(duration>0 && duration<=30)) throw Error("Invalid fragment");
      const start=Math.round(elapsed*1000);
      elapsed+=duration;
      const end=Math.round(elapsed*1000);
      if (end<=start) throw Error("Invalid timestamp");
      files.push({src:segmentUrl(line,url,".m4s"),start,end});
      duration=undefined;
    }
  }
  if (!init || !files.length || duration!==undefined) throw Error("Missing segments");
  return {init,files,identity:url.href+"\n"+text};
}

async function fragments(init,window,signal) {
  const parts=[(await download(init,signal,128*1024)).bytes];
  for (let i=0;i<window.length;i+=4) {
    const group=await Promise.all(window.slice(i,i+4).map(f=>download(f.src,signal,256*1024)));
    parts.push(...group.map(p=>p.bytes));
  }
  const buffer=new Uint8Array(parts.reduce((n,p)=>n+p.length,0));
  let pos=0;
  for (const part of parts) {buffer.set(part,pos); pos+=part.length;}
  return buffer;
}

function plan(mode,video_ms,start_ms,end_ms) {
  return {mode,video_ms,start_ms,end_ms,estimated_neurons:speechCost(end_ms-start_ms,mode)};
}

async function readHls(video,track,options,binding,signal,info) {
  const mode=options.speech_mode ?? "standard";
  const {files,init,identity}=await playlist(track,video.url,signal);
  const begin=(options.audio_start_seconds ?? 0)*1000;
  const stop=(options.audio_end_seconds ?? Infinity)*1000;
  // Zero-based [first,limit) includes every fragment overlapping the request.
  // A cursor can only advance within that interval.
  const first=files.findIndex((f,i)=>i>=info.segment-1 && f.end>begin);
  const after=files.findIndex(f=>f.start>=stop);
  const limit=after<0 ? files.length : after;
  if (first<0 || first>=limit) return {status:"out_of_range"};
  const start=files[first].start;
  info.segment=first+1;
  info.total_segments=files.length;
  info.plan=plan(mode,files.at(-1).end,start,files[limit-1].end);
  function batchEnd(index) {
    let end=index+1;
    while (end<limit && end<index+16 && files[end].end-files[index].start<=60000) end++;
    return end;
  }
  if (options.estimate_transcription) {
    if (mode==="economy") {
      // The legacy model currently reports no usage. Estimate the amount
      // retained in the plugin ledger, including each batch's margin.
      let reserved=0;
      for (let i=first;i<limit;) {
        const next=batchEnd(i);
        reserved+=speechReserve(files[next-1].end-files[i].start,mode);
        i=next;
      }
      info.plan.estimated_budget_neurons=Math.round(reserved*1000)/1000;
    }
    return {status:"estimated"};
  }
  const end=batchEnd(first);
  const vad=options.vad===true && options.skip_silence!==false;
  async function load(until) {
    const bytes=await fragments(init,files.slice(first,until),signal);
    const duration=files[until-1].end-start;
    const output=await recognize(binding,"asr",bytes,"audio/mp4",options.speech_language,duration,mode,options.skip_silence,vad);
    // A bad decode must not populate the interval cache or advance a cursor.
    if (output.no_audio || !Array.isArray(output.cues) || !Number.isFinite(output.duration_ms) ||
        output.duration_ms<=0 || Math.abs(duration-output.duration_ms)>durationToleranceMs) {
      throw Object.assign(Error("Invalid speech window"),{noAudio:output.no_audio,usage:output.usage});
    }
    return output;
  }
  const page=binding.readSpeechWindow
    ? await binding.readSpeechWindow([mode,options.speech_language,options.skip_silence!==false,vad,identity].join("\n"),first,end,load)
    : {from:first,end,output:await load(end)};
  const end_ms=files[page.end-1].end;
  return {output:page.output,origin:files[page.from].start,start_ms:start,end_ms,
    next_segment:page.end<limit ? page.end+1 : undefined};
}

async function direct(video,options,binding,signal,info) {
  if (!video.mp4) return {status:"no_audio"};
  if (info.segment!==1) return {status:"out_of_range"};
  if (options.speech_mode==="economy" || options.audio_start_seconds || options.audio_end_seconds) return {status:"unsupported"};
  if (video.duration>90) return {status:"too_large"};
  const ms=Math.round(video.duration*1000);
  if (Number.isSafeInteger(ms) && ms>0) info.plan=plan("standard",ms,0,ms);
  if (options.estimate_transcription) {
    if (!info.plan) throw Object.assign(Error("Missing duration"),{reason:"unknown_duration"});
    return {status:"estimated"};
  }
  const {bytes}=await download(video.mp4,signal,8*MiB);
  const output=await recognize(binding,"asr",bytes,"video/mp4",options.speech_language,ms,"standard",options.skip_silence);
  return {output,origin:0,start_ms:0,end_ms:output.duration_ms};
}

export async function readTranscript(video,track,options,binding) {
  const segment=options.audio_segment ?? 1;
  const info={source:"speech_recognition",transport:track ? "hls_audio" : "mp4",segment};
  const result=(status,cues=[])=>({...info,status,cues,coverage:coverage[status]+
    (info.vad?.status==="applied" ? "VAD 跳过了疑似背景声，可能漏掉轻声。可关闭 vad 复核。" :
     info.vad?.status==="uncertain" ? "人声判断不确定，本批仅过滤已确认的静音。" : "")});
  if (!options.estimate_transcription) {
    if (!binding) return result("not_configured");
    if (options.speech_mode==="economy" && !binding.supportsEconomy) return result("unsupported");
  }
  try {
    const signal=AbortSignal.timeout(20000);
    const data=track ? await readHls(video,track,options,binding,signal,info) : await direct(video,options,binding,signal,info);
    if (data.status) return result(data.status);
    const {output,origin,start_ms,end_ms,next_segment}=data;
    if (output.usage) info.usage=output.usage;
    if (output.no_audio) return result("no_audio");
    if (!Array.isArray(output.cues) || !Number.isFinite(output.duration_ms) || output.duration_ms<=0) return result("unavailable");
    Object.assign(info,{model:output.model,language:output.language,start_ms,end_ms,next_segment});
    if (options.vad && options.skip_silence!==false) info.vad=output.vad ?? {status:"unavailable"};
    // A cached page can be a strict subrange of the original inference.
    const gaps=(output.silence?.intervals ?? []).map(g=>({
      start_ms:Math.max(start_ms,origin+g.start_ms),end_ms:Math.min(end_ms,origin+g.end_ms),
      ...(g.reason==="vad" && {reason:"vad"})
    })).filter(g=>g.start_ms<g.end_ms);
    if (gaps.length) {
      const skipped_ms=gaps.reduce((total,g)=>total+g.end_ms-g.start_ms,0);
      info.silence={intervals:gaps,skipped_ms,retained_ms:end_ms-start_ms-skipped_ms};
      if (!info.silence.retained_ms) return {...result("no_speech"),coverage:gaps.some(g=>g.reason==="vad")
        ? "VAD 判断本段可能只有背景声，已跳过。可关闭 vad 复核，若有 next_segment 可继续读取。"
        : "本段已确认为 AAC 静音，未调用语音模型。若有 next_segment，可继续读取。"};
    }
    if (info.vad?.status==="applied" && !gaps.length) info.vad={...info.vad,status:"unchanged"};
    const cues=[];
    let invalid=false;
    for (const cue of output.cues) {
      if (!Number.isSafeInteger(cue.start_ms) || !Number.isSafeInteger(cue.end_ms) || cue.start_ms<0 ||
          cue.end_ms<=cue.start_ms || typeof cue.text!=="string" || !cue.text.trim()) {invalid=true;continue;}
      const begin=Math.max(start_ms,origin+cue.start_ms);
      const end=Math.min(end_ms,origin+cue.end_ms);
      if (end>begin && !gaps.some(g=>g.start_ms<=begin && g.end_ms>=end)) {
        const clipped=origin+cue.start_ms<start_ms || origin+cue.end_ms>end_ms;
        const crosses=gaps.some(g=>g.start_ms<end && g.end_ms>begin);
        cues.push({start_ms:begin,end_ms:end,text:cue.text.trim(),...(clipped && {clipped:true}),
          ...(crosses && {crosses_silence:true})});
      }
    }
    if (Number.isSafeInteger(output.omitted_from_ms) && origin+output.omitted_from_ms<end_ms) {
      info.omitted_from_ms=Math.max(start_ms,origin+output.omitted_from_ms);
      info.review_range={audio_start_seconds:Math.floor(info.omitted_from_ms/1000),audio_end_seconds:Math.ceil(end_ms/1000)};
      return {...result("partial",cues),coverage:"本批末尾时间戳不可靠，已略去 omitted_from_ms 至 end_ms 的文字。需要时用标准模式复核 review_range 指定的范围，会另计用量。"};
    }
    if (!cues.length) return result(invalid ? "unavailable" : "no_speech");
    return result(next_segment || invalid ? "partial" : "available",cues);
  } catch (err) {
    if (err.usage) info.usage=err.usage;
    if (err.noAudio) return result("no_audio");
    if (err.reason) return {...result("unavailable"),error:err.reason,coverage:recognitionErrors[err.reason]};
    return result(err.message==="size" ? "too_large" : "unavailable");
  }
}
