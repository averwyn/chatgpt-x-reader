import {excerpt, parentId, sameAuthor, validId} from "./x-context.js";
import {download, mediaDetails, mediaItems} from "./x-assets.js";

const tokenPattern = /^[a-zA-Z0-9_+/%=-]{1,2048}$/;
export function validCursor(cursor,sort) {
  if (typeof cursor !== "string" || cursor.length > 4119) return false;
  const [position,token,...rest] = cursor.split(":");
  if (rest.length || !/^(?:\d{1,3}|@\d{1,20})$/.test(position) || token===undefined) return false;
  const parts=token.split("~");
  return parts.length===(sort==="mixed" ? 2 : 1) && parts.some(t=>t!=="!") &&
    parts.every(t=>t==="" || t==="!" || tokenPattern.test(t));
}

// Keep media and a quote visible even when the reply has no prose. Fetch
// attachments only on a separate explicit read of the reply's own permalink.
function summarize(p) {
  const summary = excerpt(p);
  const media = mediaDetails(mediaItems(p).slice(0,4));
  if (media.length) summary.media_details = media.map(({type,url,alt})=>({
    type,url:url.length<=400 ? url : undefined,alt:alt?.slice(0,256).replace(/[\uD800-\uDBFF]$/,"")
  }));
  if (p.quote?.id !== p.id && validId(p.quote?.id)) summary.quote = excerpt(p.quote,500);
  if (summary.unavailable && (media.length || summary.quote)) {
    delete summary.unavailable;
    summary.status = media.length ? "media_only" : "quote_only";
  }
  return summary;
}

// The conversation endpoint may put author continuations in replies.
// Follow the full path to differentiate a self-thread from the author's
// response to a reader. Keep connected discussions below a continuation.
function connectedReplies(data, id) {
  const thread = new Map();
  for (const p of Array.isArray(data.thread) ? data.thread : []) {
    if (validId(p?.id) && p.id!==id) thread.set(p.id,p);
  }
  const replies = new Map();
  for (const p of data.replies) {
    if (!validId(p?.id) || p.id === id || thread.has(p.id) || replies.has(p.id)) continue;
    replies.set(p.id,p);
  }
  const byId = new Map([...thread,...replies]);
  const result = [];
  let excludedSelf = 0;
  for (const p of replies.values()) {
    let parent = parentId(p), depth = 1;
    const byAuthor = sameAuthor(data.status,p);
    let selfChain = byAuthor;
    const seen = new Set([p.id]);
    while (byId.has(parent) && !seen.has(parent) && depth<40) {
      seen.add(parent);
      depth++;
      const ancestor = byId.get(parent);
      selfChain &&= sameAuthor(data.status,ancestor);
      parent = parentId(ancestor);
    }
    if (parent !== id) continue;
    if (selfChain) {excludedSelf++; continue;}
    result.push({p,depth,byAuthor});
  }
  return {replies:result,byId,excludedSelf};
}

async function page(id,sort,cursor,agent,signal) {
  const url = new URL("https://api.fxtwitter.com/2/conversation/"+id);
  url.searchParams.set("ranking_mode",sort);
  if (cursor) url.searchParams.set("cursor",cursor);
  const {bytes} = await download(url,signal,2*1024*1024,{"User-Agent":agent,Accept:"application/json"});
  const data = JSON.parse(new TextDecoder().decode(bytes));
  if ((data.code && data.code!==200) || data.status?.id!==id || !Array.isArray(data.replies)) {
    throw Error("Invalid conversation");
  }
  return data;
}

// Keep the two upstream rankings independent. A failed or exhausted stream
// must not erase the other stream's verified replies or restart from page 1.
async function collect(id,sort,cursor,agent,signal,maxPages) {
  const result={replies:[],thread:[],next:"!",read:0,failed:false};
  const tokens=new Set(), ids=new Set();
  while (cursor!=="!" && result.read<maxPages) {
    tokens.add(cursor);
    let data;
    try { data=await page(id,sort,cursor,agent,signal); }
    catch { result.failed=true; break; }
    result.read++;
    result.status ??= data.status;
    if (Array.isArray(data.thread)) result.thread.push(...data.thread.slice(0,500));
    const before=ids.size;
    for (const p of data.replies.slice(0,500)) {
      if (validId(p?.id) && !ids.has(p.id)) {
        ids.add(p.id);
        result.replies.push(p);
      }
    }
    const next=data.cursor?.bottom;
    if (ids.size===before || typeof next!=="string" || !tokenPattern.test(next) || tokens.has(next)) {
      result.next="!";
      break;
    }
    result.next=cursor=next;
  }
  return result;
}

export async function readComments(id, options, agent) {
  const sort = options.comments_sort ?? "likes";
  const pages = options.comments_pages ?? 1;
  const wide = sort==="mixed" || pages>1;
  const limit = options.comments_limit ?? (wide ? 100 : 10);
  const modes = sort==="mixed" ? ["likes","recency"] : [sort];
  const [position,cursor] = (options.comments_cursor ?? (sort==="mixed" ? "0:~" : "0:")).split(":");
  const tokens = cursor.split("~");
  try {
    const signal = AbortSignal.timeout(wide ? 15000 : 6500);
    const streams = await Promise.all(modes.map((mode,i)=>collect(id,mode,tokens[i],agent,signal,pages)));
    const pages_read = streams.reduce((count,s)=>count+s.read,0);
    if (!pages_read) throw Error("Comments unavailable");
    const partial=streams.some(s=>s.failed);
    // Interleave results to keep both rankings represented in a short output.
    // Validate ancestry only after joining pages, so late parents count.
    const data={status:streams.find(s=>s.status).status,thread:streams.flatMap(s=>s.thread),replies:[]};
    const count=Math.max(...streams.map(s=>s.replies.length));
    for (let row=0;row<count;row++) {
      for (const s of streams) if (s.replies[row]) data.replies.push(s.replies[row]);
    }
    const {replies,byId,excludedSelf} = connectedReplies(data,id);
    const items = [];
    // Resume after the last ID, not a shifting row number. Numeric offsets
    // remain valid for cursors issued by earlier development builds.
    let index = Number(position), remaining = wide ? 48000 : 16000;
    if (position.startsWith("@")) {
      index = replies.findIndex(({p})=>p.id===position.slice(1))+1;
      if (!index) return {status:"stale_cursor",sort,items:[],coverage:"评论排序或可见范围已变化，请从第一页重新读取。"};
    }
    while (index < replies.length && items.length < limit) {
      const {p,depth,byAuthor} = replies[index];
      const item = {...summarize(p),parent_id:parentId(p),depth,
        likes:Number.isSafeInteger(p.likes) ? p.likes : undefined,
        published_at:typeof p.created_at==="string" ? p.created_at : undefined};
      if (byAuthor) item.author_reply = true;
      if (depth>1 && !items.some(other=>other.id===item.parent_id)) item.parent = excerpt(byId.get(item.parent_id),400);
      const length = JSON.stringify(item).length;
      if (length > remaining && items.length) break;
      if (length <= remaining) {
        items.push(item);
        remaining -= length;
      }
      index++;
    }
    const next = streams.map(s=>s.next);
    const status = items.length ? "sample" : excludedSelf ? "filtered" : "empty";
    const coverage = {
      sample:"仅列出可核对回复关系的评论样本，排序和可见范围可能变化。",
      filtered:"本页排除了作者续帖，未取得其他可核对评论。如果有 next_cursor，可以继续读取。",
      empty:"本页未取得可核对的评论，不能据此判定评论总数。"
    };
    const next_cursor = index < replies.length && items.length ? "@"+items.at(-1).id+":"+cursor :
      status!=="empty" && next.some(t=>t!=="!") ? "0:"+next.join("~") : undefined;
    const total = data.status.replies;
    return {status,sort,items,next_cursor,pages_read,unique_comments:replies.length,partial,
      excluded_self_posts:excludedSelf,
      reported_replies:Number.isSafeInteger(total) && total>=0 ? total : undefined,
      coverage:coverage[status]+(partial ? "部分上游页面读取失败，已保留成功取得的内容。" : "")};
  } catch {
    return {status:"unavailable",sort,items:[],coverage:"评论接口不可用，或无法核对目标帖子。"};
  }
}
