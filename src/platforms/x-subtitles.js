import {assetUrl, download} from "./x-assets.js";
import {readTranscript} from "./x-audio.js";

const origin = "https://video.twimg.com";
const coverage = {
  available:"已提取公开字幕轨。时间为毫秒，自动字幕可能有误。",
  partial:"只取得部分字幕，存在读取失败、片段或长度限制。",
  no_video:"上游未提供对应视频。", no_track:"公开播放列表中没有可提取的字幕轨。",
  no_match:"未找到指定语言，请参考 languages。",
  out_of_range:"指定偏移量已超出本次取得的字幕范围。",
  unavailable:"无法读取或验证字幕。未对音频进行转写。"
};

// Store CDN references internally. Captions alone never trigger media downloads.
export function videoPlaylists(media) {
  return media.flatMap((m,i)=>{
    if (m?.type!=="video") return [];
    const formats = Array.isArray(m.formats) ? m.formats : [];
    const urls = formats.map(f=>f?.url);
    const url = [...urls,m.url].map(value=>assetUrl(value,origin)).find(u=>u?.pathname.endsWith(".m3u8"));
    const mp4 = [...formats,{url:m.url}].filter(f=>f?.url)
      .sort((a,b)=>(a.bitrate || Infinity)-(b.bitrate || Infinity))
      .map(f=>assetUrl(f.url,origin)).find(u=>u?.pathname.endsWith(".mp4"));
    return [{slot:i+1,url,mp4,duration:m.duration}];
  });
}

async function load(url,signal) {
  if (!url || !/\.(?:m3u8|vtt)$/i.test(url.pathname)) throw Error("Invalid caption URL");
  const {bytes} = await download(url,signal,url.pathname.endsWith(".m3u8") ? 128*1024 : 512*1024);
  const text = new TextDecoder("utf-8",{fatal:true}).decode(bytes).replace(/\r\n?/g,"\n").trim();
  if (!/^(?:#EXTM3U|WEBVTT)(?:\s|$)/.test(text)) throw Error("Unrecognized captions");
  return text;
}

function tracks(text,type="SUBTITLES") {
  const result = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("#EXT-X-MEDIA:")) continue;
    const attrs = {};
    // Quoted attribute values (including NAME and CHARACTERISTICS) can contain commas.
    for (const m of line.slice(13).matchAll(/(?:^|,)\s*([A-Z0-9-]+)=(?:"([^"]*)"|([^,]*))/g)) {
      attrs[m[1]] = m[2] ?? m[3];
    }
    if (attrs.TYPE === type && attrs.URI) result.push({
      uri:attrs.URI,group:attrs["GROUP-ID"],language:attrs.LANGUAGE || "und",default:attrs.DEFAULT==="YES",
      auto_generated:/auto-generated/i.test([attrs.NAME,attrs.CHARACTERISTICS].join(" "))
    });
  }
  return result;
}

function timestamp(value) {
  if (!/^(?:\d{2,5}:)?[0-5]\d:[0-5]\d\.\d{3}$/.test(value)) return;
  const [whole,ms] = value.split(".");
  return whole.split(":").reduce((n,x)=>n*60+Number(x),0)*1000+Number(ms);
}

function parseVtt(text) {
  if (!text.startsWith("WEBVTT")) throw Error("Missing WebVTT");
  const cues = [];
  const entities = {amp:"&",lt:"<",gt:">",nbsp:" ",quot:'"',apos:"'"};
  let partial = false;
  for (const block of text.split(/\n[ \t]*\n+/)) {
    if (/^(WEBVTT|NOTE|STYLE|REGION)(?:\s|$)/.test(block)) continue;
    const lines = block.split("\n");
    const i = lines[0].includes("-->") ? 0 : 1;
    const m = /^(\S+)\s+-->\s+(\S+)/.exec(lines[i]);
    const start_ms = m && timestamp(m[1]), end_ms = m && timestamp(m[2]);
    const raw = lines.slice(i+1).join("\n");
    const value = raw.replace(/<[^<>\n]*>/g,"")
      .replace(/&(amp|lt|gt|nbsp|quot|apos);/g,(_,name)=>entities[name]).trim();
    if (!m || start_ms===undefined || !(end_ms>start_ms) || !value) { partial = true; continue; }
    const voices = [...raw.matchAll(/<v(?:\.[^\s>]+)*[ \t]+([^<>\n]{1,100})>/g)];
    const speaker = voices.length===1 && voices[0].index===0 ? voices[0][1].trim() : undefined;
    cues.push({start_ms,end_ms,text:value,speaker});
  }
  return {cues,partial};
}

async function readTrack(url,signal,segment) {
  const text = await load(url,signal);
  if (text.startsWith("WEBVTT")) return segment===1 ? parseVtt(text) : {outOfRange:true};
  if (text.includes("#EXT-X-KEY:")) throw Error("Encrypted track");
  const files = text.split("\n").map(s=>s.trim()).filter(line=>line && !line.startsWith("#"));
  if (!files.length) throw Error("Empty track");
  if (segment>files.length) return {outOfRange:true};
  const cues = [], failed = [];
  // Include one previous file for overlap detection on resumed reads.
  // All segment numbers exposed to the client are one-based.
  const from = Math.max(0,segment-2);
  const end = Math.min(files.length,from+8);
  let partial = end<files.length || !text.includes("#EXT-X-ENDLIST");
  const seen = new Set();
  async function fetchPart(file) {
    try {
      const src = assetUrl(file,origin,url);
      if (!src?.pathname.endsWith(".vtt")) return null;
      return parseVtt(await load(src,signal));
    } catch { return null; }
  }
  // Bounded parallelism avoids serial request delays without losing order.
  for (let i=from; i<end; i+=2) {
    const batch = files.slice(i,Math.min(i+2,end));
    const parts = await Promise.all(batch.map(fetchPart));
    for (const [j,part] of parts.entries()) {
      const number = i+j+1;
      if (!part) { failed.push(number); continue; }
      partial ||= part.partial;
      for (const cue of part.cues) {
        const key = JSON.stringify(cue);
        if (number>=segment && !seen.has(key)) cues.push(cue);
        seen.add(key);
      }
    }
    if (signal.aborted) {
      for (let k=i+batch.length; k<end; k++) failed.push(k+1);
      break;
    }
  }
  return {cues,partial:partial || failed.length>0,failed,total:files.length,
    nextSegment:end<files.length ? end+1 : undefined};
}

export async function readVideo(playlists,options,signal,slot,binding) {
  const index = options.video_index ? options.video_index-1 : slot ? playlists.findIndex(p=>p.slot===slot) : 0;
  const info = {video_index:index>=0 ? index+1 : undefined,total_videos:playlists.length};
  const video=playlists[index];
  let text;
  if (video?.url) {
    try { text=await load(video.url,signal); } catch { /* Report a failed lookup separately from a missing track. */ }
  }
  const subtitles=await readSubtitles(video,text,options,signal,info);
  if (!options.transcribe_if_missing && !options.estimate_transcription) return {subtitles};
  if (subtitles.status==="no_track" && !text?.includes("#EXT-X-SESSION-KEY:")) {
    const tracksAvailable=tracks(text ?? "","AUDIO");
    const audio=tracksAvailable.find(a=>a.group==="audio-64000") ?? tracksAvailable.find(a=>a.default) ?? tracksAvailable[0];
    const transcript=await readTranscript(video,audio,options,binding);
    return {subtitles,transcript:{video_index:info.video_index,...transcript}};
  }
  const needed = !["available","partial"].includes(subtitles.status);
  return {subtitles,transcript:{status:needed ? "skipped" : "not_needed",cues:[],
    coverage:needed ? "未确认视频缺少字幕，未转写音频。" : "优先使用已有字幕。"}};
}

async function readSubtitles(video,text,options,signal,info) {
  const result = (status,cues=[])=>({...info,status,cues,coverage:coverage[status]});
  if (!video) return result("no_video");
  const master = video.url;
  if (!master && video.mp4 && (options.transcribe_if_missing || options.estimate_transcription)) return result("no_track");
  if (!text?.startsWith("#EXTM3U")) return result("unavailable");
  try {
    const choices = tracks(text);
    if (!choices.length) return result("no_track");
    info.languages = [...new Set(choices.map(c=>c.language))];
    const lang = options.subtitle_language?.toLowerCase();
    const wanted = lang ?? (choices.find(c=>c.default) ?? choices[0]).language.toLowerCase();
    const exact = choices.filter(c=>c.language.toLowerCase()===wanted);
    const matches = exact.length ? exact : choices.filter(c=>c.language.toLowerCase().startsWith(wanted+"-"));
    const track = matches.find(c=>!c.auto_generated) ?? matches.find(c=>c.default) ?? matches[0];
    if (!track) return result("no_match");
    info.language = track.language;
    info.auto_generated = track.auto_generated;
    const segment = options.subtitle_segment ?? 1;
    const data = await readTrack(assetUrl(track.uri,origin,master),signal,segment);
    if (data.outOfRange) return result("out_of_range");
    if (data.total>1) {
      info.segment = segment;
      info.total_segments = data.total;
    }
    if (data.failed?.length) info.failed_segments = data.failed;
    if (data.nextSegment) info.next_segment = data.nextSegment;
    if (!data.cues.length) return result("unavailable");
    const offset = options.subtitle_offset ?? 0;
    if (offset >= data.cues.length) return result("out_of_range");
    const cues = [];
    let remaining = 24000;
    for (const cue of data.cues.slice(offset)) {
      const length = JSON.stringify(cue).length;
      if (length>remaining) {
        data.partial = true;
        if (!cues.length) cues.push({...cue,text:cue.text.slice(0,3000).replace(/[\uD800-\uDBFF]$/,""),truncated:true});
        break;
      }
      remaining -= length;
      cues.push(cue);
    }
    if (offset+cues.length < data.cues.length) {
      info.next_offset = offset+cues.length;
      delete info.next_segment;
    }
    return result(data.partial ? "partial" : "available",cues);
  } catch { return result("unavailable"); }
}
