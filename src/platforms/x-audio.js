import {assetUrl,download} from "./x-assets.js";
import {recognize,recognitionErrors} from "../recognition.js";

const origin = "https://video.twimg.com";
const MiB = 1024*1024;
const coverage = {
  not_configured:"当前服务未启用语音转写。", no_audio:"未取得可用的音轨。",
  no_speech:"本段未检测到可转写的语音。", out_of_range:"起始音频片段超出范围。",
  unavailable:"音频读取或转写失败，未使用帖子文字代替。", too_large:"没有分离音轨且视频超出单次转写限制。",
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
async function fragments(track,master,segment,signal) {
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
      files.push({src:segmentUrl(line,url,".m4s"),start:elapsed,duration});
      elapsed+=duration;
      duration=undefined;
    }
  }
  if (!init || !files.length || duration!==undefined) throw Error("Missing segments");
  if (segment>files.length) return {error:"out_of_range"};
  const window=[];
  let seconds=0;
  for (const entry of files.slice(segment-1,segment-1+16)) {
    if (seconds+entry.duration>60) break;
    window.push(entry.src);
    seconds+=entry.duration;
  }
  const parts=[(await download(init,signal,128*1024)).bytes];
  for (let i=0;i<window.length;i+=4) {
    const group=await Promise.all(window.slice(i,i+4).map(src=>download(src,signal,256*1024)));
    parts.push(...group.map(p=>p.bytes));
  }
  const buffer=new Uint8Array(parts.reduce((n,p)=>n+p.length,0));
  let pos=0;
  for (const part of parts) {buffer.set(part,pos); pos+=part.length;}
  const start_ms = Math.round(files[segment-1].start*1000);
  const next=segment+window.length;
  return {bytes:buffer,start_ms,duration:Math.round(seconds*1000),total_segments:files.length,
    next_segment:next<=files.length ? next : undefined};
}

async function direct(video,segment,signal) {
  if (!video.mp4) return {error:"no_audio"};
  if (segment!==1) return {error:"out_of_range"};
  if (video.duration>90) return {error:"too_large"};
  const {bytes}=await download(video.mp4,signal,8*MiB);
  return {bytes,start_ms:0};
}

export async function readTranscript(video,track,options,binding) {
  const segment=options.audio_segment ?? 1;
  const info={source:"speech_recognition",transport:track ? "hls_audio" : "mp4",segment};
  const result=(status,cues=[])=>({...info,status,cues,coverage:coverage[status]});
  if (!binding) return result("not_configured");
  try {
    const signal=AbortSignal.timeout(20000);
    const data=track ? await fragments(track,video.url,segment,signal) : await direct(video,segment,signal);
    if (data.error) return result(data.error);
    const output=await recognize(binding,"asr",data.bytes,track ? "audio/mp4" : "video/mp4",
      options.speech_language,data.duration ?? Math.round(video.duration*1000));
    if (output.usage) info.usage=output.usage;
    if (output.no_audio) return result("no_audio");
    if (!Array.isArray(output.cues) || !Number.isFinite(output.duration_ms) || output.duration_ms<=0) return result("unavailable");
    const duration=data.duration ?? output.duration_ms;
    // Do not advance a resume cursor when the decoder silently lost media.
    if (Math.abs(duration-output.duration_ms)>1500) return result("unavailable");
    const start=data.start_ms;
    Object.assign(info,{model:output.model,language:output.language,start_ms:start,end_ms:start+duration,
      total_segments:data.total_segments,next_segment:data.next_segment});
    const cues=[];
    for (const cue of output.cues) {
      const end=Math.min(duration,cue.end_ms);
      if (!Number.isSafeInteger(cue.start_ms) || !Number.isSafeInteger(cue.end_ms) || cue.start_ms<0 ||
          end<=cue.start_ms || typeof cue.text!=="string" || !cue.text.trim()) continue;
      cues.push({start_ms:cue.start_ms+start,end_ms:end+start,text:cue.text.trim()});
    }
    if (!cues.length) return result(output.cues.length ? "unavailable" : "no_speech");
    return result(data.next_segment || cues.length<output.cues.length ? "partial" : "available",cues);
  } catch (err) {
    if (err.reason) return {...result("unavailable"),error:err.reason,coverage:recognitionErrors[err.reason]};
    return result(err.message==="size" ? "too_large" : "unavailable");
  }
}
