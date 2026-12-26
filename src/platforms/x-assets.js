import {webUrl} from "./x-article.js";
import {recognizePictures} from "../recognition.js";

export function mediaItems(post) {
  return Array.isArray(post.media?.all) ? post.media.all :
    Array.isArray(post.media_extended) ? post.media_extended : [];
}

export function mediaDetails(items) {
  return items.flatMap(item=>{
    const url = webUrl(item?.url);
    if (!url) return [];
    const value = item.altText ?? item.alt_text ?? item.alt;
    const alt = typeof value==="string" ? value.trim() : "";
    return [{url,type:item.type,alt:alt || undefined,thumbnail:webUrl(item.thumbnail_url)}];
  });
}

// Check both the declared length and the bytes actually read, including
// chunked or transparently decompressed bodies. Never follow a redirect.
export async function download(url, signal, maxBytes, headers) {
  const response = await fetch(url.href,{signal,redirect:"manual",headers});
  const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel();
    throw Error(response.ok && response.body ? "size" : "http");
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const {value,done} = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw Error("size");
    }
    chunks.push(value);
  }
  if (chunks.length === 1) return {mime,bytes:chunks[0]};
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk,offset);
    offset += chunk.byteLength;
  }
  return {mime,bytes};
}

export function assetUrl(value, origin, base) {
  if (typeof value !== "string" || !value || value.length > 4096) return;
  try {
    const url = new URL(value,base);
    if (url.protocol === "https:" && url.origin === origin && !url.username && !url.password) {
      url.hash = "";
      return url;
    }
  } catch { /* Reject malformed URLs before contacting the CDN. */ }
}

function isImage({bytes,mime}) {
  const match = (...values) => values.every((value,i)=>bytes[i]===value);
  if (mime === "image/jpeg") return match(255,216,255) && bytes.at(-2)===255 && bytes.at(-1)===217;
  if (mime === "image/png") return match(137,80,78,71,13,10,26,10);
  if (mime === "image/webp") return match(82,73,70,70) && String.fromCharCode(...bytes.slice(8,12))==="WEBP";
  return false;
}

function encode(bytes) {
  if (bytes.toBase64) return bytes.toBase64();
  let binary = "";
  for (let i=0; i<bytes.length; i+=8192) binary += String.fromCharCode(...bytes.subarray(i,i+8192));
  return btoa(binary);
}

function photos(post) {
  const details = new Map(post.media_details?.map(item=>[item.url,item]));
  const blocks = new Map();
  for (const {url,block} of post.illustrations ?? []) {
    if (!blocks.has(url)) blocks.set(url,block);
  }
  const images = new Map();
  // Article media_entities can be in upload order. Follow the actual
  // article blocks before considering unplaced attachments and the cover.
  for (const url of [...details.keys(),...blocks.keys(),...(post.media ?? []),post.cover]) {
    if (!url) continue;
    const item = details.get(url);
    if (item?.type && !["photo","image"].includes(item.type)) continue;
    const src = assetUrl(url,"https://pbs.twimg.com");
    const safe = src?.pathname.startsWith("/media/");
    if (!safe && !item?.type && url !== post.cover && !post.article) continue;
    if (safe) src.searchParams.set("name","medium");
    const key = src?.href ?? url;
    const kind = blocks.has(url) ? "article" : url===post.cover ? "cover" : "photo";
    if (!images.has(key)) images.set(key,{url,kind,article_block:blocks.get(url),alt:item?.alt,src:safe ? src : undefined});
  }
  return [...images.values()];
}

async function imageFile(src,single,signal) {
  // Keep a four-image response within 2 MiB before base64 encoding. A
  // focused read can spend more of the budget on a legible screenshot.
  const sizes = single ? ["large","medium","small"] : ["medium","small"];
  for (const size of sizes) {
    try {
      src.searchParams.set("name",size);
      return await download(src,signal,(size==="large" ? 1536 : 512)*1024);
    } catch (err) {
      if (err.message!=="size" || signal.aborted || size==="small") throw err;
    }
  }
}

export async function readImages(post, index, signal, slot, options, binding) {
  if (!options.include_images && !binding) return {ocr:await recognizePictures(null)};
  const all = photos(post);
  if (slot && index===undefined) {
    const detail = post.media_details?.[slot-1];
    index = detail ? all.findIndex(p=>p.url===detail.url)+1 : slot;
    if (!index) index = all.length+1;
  }
  const start = (index ?? 1)-1;
  const selected = all.slice(start,start+(index ? 1 : 4));
  const results = await Promise.all(selected.map(async ({src,...fields},i)=>{
    const item = {index:start+i+1,...fields};
    if (!src) return {item:{...item,error:"unsupported_source"}};
    try {
      const file = await imageFile(src,!!index,signal);
      if (!isImage(file)) return {item:{...item,error:"invalid_image"}};
      item.size = src.searchParams.get("name");
      return {item,file};
    } catch (err) {
      const error = signal.aborted ? "timeout" : err.message==="size" ? "too_large" : "download_failed";
      return {item:{...item,error}};
    }
  }));
  const contentBlocks = [];
  const items = results.map(({item,file})=>{
    if (file && options.include_images) {
      item.content_index = contentBlocks.push({type:"image",mimeType:file.mime,data:encode(file.bytes)});
    }
    return item;
  });
  const count = results.filter(r=>r.file).length;
  const status = !all.length ? "no_images" : !items.length ? "out_of_range" : !count ? "unavailable" :
    count < (index ? 1 : all.length) ? "partial" : "available";
  const coverage = {
    out_of_range:"指定位置没有可选图片，请核对编号。",
    no_images:"未找到对应图片。",unavailable:"未能取得所选图片，不能据链接或说明推断图中内容。",
    partial:"部分图片未附上。可用 image_index 单独读取其他图片。",
    available:"图片已附在 MCP 响应中。按 content_index 对应图片，alt 仅为原有文字说明。"
  };
  const images={status,total:all.length,items,coverage:coverage[status]};
  const result=options.include_images ? {images,contentBlocks} : {};
  if (options.include_ocr) result.ocr=await recognizePictures(binding,images,results.map(r=>r.file));
  return result;
}
