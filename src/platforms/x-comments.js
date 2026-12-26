import {excerpt, parentId, sameAuthor, validId} from "./x-context.js";
import {download, mediaDetails, mediaItems} from "./x-assets.js";

const tokenPattern = /^[a-zA-Z0-9_+/%=-]{1,2048}$/;
export function validCursor(cursor) {
  if (typeof cursor !== "string" || cursor.length > 2070) return false;
  const [position,token,...rest] = cursor.split(":");
  return rest.length === 0 && /^(?:\d{1,3}|@\d{1,20})$/.test(position) &&
    (token === "" || tokenPattern.test(token));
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
  for (const p of data.replies.slice(0,500)) {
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

export async function readComments(id, options, agent) {
  const sort = options.comments_sort ?? "likes";
  const limit = options.comments_limit ?? 10;
  const [position,cursor] = (options.comments_cursor ?? "0:").split(":");
  const url = new URL("https://api.fxtwitter.com/2/conversation/"+id);
  url.searchParams.set("ranking_mode",sort);
  if (cursor) url.searchParams.set("cursor",cursor);
  try {
    const {bytes} = await download(url,AbortSignal.timeout(6500),2*1024*1024,
      {"User-Agent":agent,Accept:"application/json"});
    const data = JSON.parse(new TextDecoder().decode(bytes));
    if ((data.code && data.code!==200) || data.status?.id!==id || !Array.isArray(data.replies)) {
      throw Error("Invalid conversation");
    }
    const {replies,byId,excludedSelf} = connectedReplies(data,id);
    const items = [];
    // Resume after the last ID, not a shifting row number. Numeric offsets
    // remain valid for cursors issued by earlier development builds.
    let index = Number(position), remaining = 16000;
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
    const next = data.cursor?.bottom;
    const status = items.length ? "sample" : excludedSelf ? "filtered" : "empty";
    const coverage = {
      sample:"仅列出本页可核对回复关系的评论样本，排序和可见范围可能变化。",
      filtered:"本页排除了作者续帖，未取得其他可核对评论。如果有 next_cursor，可以继续读取。",
      empty:"本页未取得可核对的评论，不能据此判定评论总数。"
    };
    const next_cursor = index < replies.length && items.length ? "@"+items.at(-1).id+":"+cursor :
      status!=="empty" && typeof next==="string" && tokenPattern.test(next) && next!==cursor ? "0:"+next : undefined;
    const total = data.status.replies;
    return {status,sort,items,next_cursor,excluded_self_posts:excludedSelf,
      reported_replies:Number.isSafeInteger(total) && total>=0 ? total : undefined,
      coverage:coverage[status]};
  } catch {
    return {status:"unavailable",sort,items:[],coverage:"评论接口不可用，或无法核对目标帖子。"};
  }
}
