import {excerpt, parentId, validId} from "./x-context.js";
import {download} from "./x-assets.js";

const tokenPattern = /^[a-zA-Z0-9_+/%=-]{1,2048}$/;
export function validCursor(cursor) {
  if (typeof cursor !== "string" || cursor.length > 2052) return false;
  const [offset,token,...rest] = cursor.split(":");
  return rest.length === 0 && /^\d{1,3}$/.test(offset) && (token === "" || tokenPattern.test(token));
}

// Conversation pages can contain nested replies out of order. Only accept
// a comment if its parent chain on this page leads to the exact focus.
function connectedReplies(data, id) {
  const thread = new Set(Array.isArray(data.thread) ? data.thread.map(p=>p?.id) : []);
  const replies = new Map();
  for (const p of data.replies.slice(0,500)) {
    if (!validId(p?.id) || p.id === id || thread.has(p.id) || replies.has(p.id)) continue;
    replies.set(p.id,p);
  }
  const result = [];
  for (const p of replies.values()) {
    let parent = parentId(p), depth = 1;
    const seen = new Set([p.id]);
    while (replies.has(parent) && !seen.has(parent) && depth<40) {
      seen.add(parent);
      depth++;
      parent = parentId(replies.get(parent));
    }
    if (parent !== id) continue;
    result.push({...excerpt(p),parent_id:parentId(p),depth,
      likes:Number.isSafeInteger(p.likes) ? p.likes : undefined,
      published_at:typeof p.created_at==="string" ? p.created_at : undefined});
  }
  return result;
}

export async function readComments(id, options, agent) {
  const sort = options.comments_sort ?? "likes";
  const limit = options.comments_limit ?? 10;
  const [offset,cursor] = (options.comments_cursor ?? "0:").split(":");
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
    const replies = connectedReplies(data,id);
    const items = [];
    let index = Number(offset), remaining = 16000;
    while (index < replies.length && items.length < limit) {
      const item = replies[index];
      const length = JSON.stringify(item).length;
      if (length > remaining && items.length) break;
      if (length <= remaining) {
        items.push(item);
        remaining -= length;
      }
      index++;
    }
    // Resume within this page before advancing the upstream cursor. Refetches
    // are best effort because new replies can change live ranking.
    const next = data.cursor?.bottom;
    const next_cursor = index < replies.length ? index+":"+cursor :
      items.length && typeof next==="string" && tokenPattern.test(next) && next!==cursor ? "0:"+next : undefined;
    const status = items.length ? "sample" : "empty";
    return {status,sort,items,next_cursor,
      coverage:items.length ? "仅列出本页可核对回复关系的评论样本，排序和可见范围可能变化。" :
        "本页未取得可核对的评论，不能据此判定评论总数。"};
  } catch {
    return {status:"unavailable",sort,items:[],coverage:"评论接口不可用，或无法核对目标帖子。"};
  }
}
