import {assetUrl, download} from "./x-assets.js";

const origin = "https://video.twimg.com";
const coverage = {
  available:"已提取公开字幕轨。时间为毫秒，自动字幕可能有误。",
  partial:"只取得部分字幕，存在读取失败、片段或长度限制。",
  no_video:"上游未提供对应视频。", no_track:"公开播放列表中没有可提取的字幕轨。",
  no_match:"未找到指定语言，请参考 languages。",
  out_of_range:"指定偏移量已超出本次取得的字幕范围。",
  unavailable:"无法读取或验证字幕。未对音频进行转写。"
};

// Store only a playlist URL per video, never download audio or video variants.
export function videoPlaylists(media) {
  return media.filter(m=>m?.type==="video").map(m=>{
    const urls = Array.isArray(m.formats) ? m.formats.map(f=>f?.url) : [];
    return [...urls,m.url].map(url=>assetUrl(url,origin)).find(u=>u?.pathname.endsWith(".m3u8"));
  });
}

async function load(url,signal) {
  if (!url || !/\.(?:m3u8|vtt)$/i.test(url.pathname)) throw Error("Invalid caption URL");
  const {bytes} = await download(url,signal,url.pathname.endsWith(".m3u8") ? 128*1024 : 512*1024);
  const text = new TextDecoder("utf-8",{fatal:true}).decode(bytes).replace(/\r\n?/g,"\n").trim();
  if (!/^(?:#EXTM3U|WEBVTT)(?:\s|$)/.test(text)) throw Error("Unrecognized captions");
  return text;
}

function tracks(text) {
  const result = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("#EXT-X-MEDIA:")) continue;
    const attrs = {};
    // Quoted attribute values (including NAME and CHARACTERISTICS) can contain commas.
    for (const m of line.slice(13).matchAll(/(?:^|,)\s*([A-Z0-9-]+)=(?:"([^"]*)"|([^,]*))/g)) {
      attrs[m[1]] = m[2] ?? m[3];
    }
    if (attrs.TYPE === "SUBTITLES" && attrs.URI) result.push({
      uri:attrs.URI,language:attrs.LANGUAGE || "und",default:attrs.DEFAULT==="YES",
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
    const value = lines.slice(i+1).join("\n").replace(/<[^<>\n]*>/g,"")
      .replace(/&(amp|lt|gt|nbsp|quot|apos);/g,(_,name)=>entities[name]).trim();
    if (!m || start_ms===undefined || !(end_ms>start_ms) || !value) { partial = true; continue; }
    cues.push({start_ms,end_ms,text:value});
  }
  return {cues,partial};
}

async function readTrack(url,signal) {
  const text = await load(url,signal);
  if (text.startsWith("WEBVTT")) return parseVtt(text);
  if (text.includes("#EXT-X-KEY:")) throw Error("Encrypted track");
  const files = text.split("\n").map(s=>s.trim()).filter(line=>line && !line.startsWith("#"));
  const cues = [];
  let partial = files.length>8 || !text.includes("#EXT-X-ENDLIST");
  // A segment may repeat a cue straddling its boundary. Keep distinct
  // occurrences of the same words when their timestamps differ.
  const seen = new Set();
  for (const file of files.slice(0,8)) {
    try {
      const src = assetUrl(file,origin,url);
      if (!src?.pathname.endsWith(".vtt")) throw Error("Not WebVTT");
      const part = parseVtt(await load(src,signal));
      partial ||= part.partial;
      for (const cue of part.cues) {
        const key = JSON.stringify(cue);
        if (!seen.has(key)) cues.push(cue);
        seen.add(key);
      }
    } catch { partial = true; }
    if (signal.aborted) {partial = true; break;}
  }
  return {cues,partial};
}

export async function readSubtitles(playlists,options,signal) {
  const video_index = options.video_index ?? 1;
  const info = {video_index,total_videos:playlists.length};
  const result = (status,cues=[])=>({...info,status,cues,coverage:coverage[status]});
  if (video_index > playlists.length) return result("no_video");
  const master = playlists[video_index-1];
  try {
    const text = await load(master,signal);
    if (!text.startsWith("#EXTM3U")) throw Error("Missing playlist");
    const choices = tracks(text);
    if (!choices.length) return result("no_track");
    info.languages = [...new Set(choices.map(c=>c.language))];
    const lang = options.subtitle_language?.toLowerCase();
    const track = lang ? choices.find(c=>c.language.toLowerCase()===lang) ??
      choices.find(c=>c.language.toLowerCase().startsWith(lang+"-")) :
      choices.find(c=>c.default) ?? choices[0];
    if (!track) return result("no_match");
    info.language = track.language;
    info.auto_generated = track.auto_generated;
    const data = await readTrack(assetUrl(track.uri,origin,master),signal);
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
    if (offset+cues.length < data.cues.length) info.next_offset = offset+cues.length;
    return result(data.partial ? "partial" : "available",cues);
  } catch { return result("unavailable"); }
}
