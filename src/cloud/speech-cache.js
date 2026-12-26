import {encode} from "../media.js";

// A batch can begin in the middle of a previous one. Return exactly one
// contiguous span per MCP page, ending at a cache boundary if necessary.
// Only completed VOD playlists qualify. Keep no URLs or media in the cache.
export function speechWindows(now) {
  const pages=new Set();
  return async function read(track,start,end,load) {
    const hash=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(track));
    const key=encode(new Uint8Array(hash));
    for (const page of pages) {
      if (page.until<=now()) {pages.delete(page);continue;}
      if (page.key!==key || page.end<=start || page.start>=end) continue;
      if (page.start<=start) {
        const output=await page.job;
        return {from:page.start,end:Math.min(end,page.end),
          output:{...output,usage:{provider:"workers_ai",cached:true,neurons:0}}};
      }
      end=page.start;
    }
    if (pages.size>=256) pages.delete(pages.values().next().value);
    const page={key,start,end,job:load(end),until:Infinity};
    pages.add(page);
    try {
      const output=await page.job;
      if (JSON.stringify(output).length>24000) pages.delete(page);
      page.until=now()+60*60*1000;
      return {from:start,end,output};
    } catch (err) {
      pages.delete(page);
      throw err;
    }
  };
}
