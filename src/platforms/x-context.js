// The thread endpoint may include other people's replies. Reconstruct only
// the author's unambiguous parent/child chain around the requested post.
export const validId = id => typeof id === "string" && /^\d{1,20}$/.test(id);
export const parentId = post => post.replying_to?.status ?? post.replying_to_status;
function handle(post) {
  const value = post.author?.screen_name ?? post.user_screen_name;
  return typeof value === "string" ? value : undefined;
}
const link = id => "https://x.com/i/status/" + id;
const maxPosts = 40;
const maxContext = 24000;

export function hasBody(value) {
  return typeof value === "string" &&
    !!value.replace(/https?:\/\/\S+|(?:^|\s)t\.co\/\S+|[\u200b-\u200f\ufeff\s]/gi,"").trim();
}

export function sameAuthor(a, b) {
  if (a.author?.id && b.author?.id) return a.author.id === b.author.id;
  const name = handle(a);
  return typeof name === "string" && name !== "" && name.toLowerCase() === handle(b)?.toLowerCase();
}

// Do not recursively expand quoted posts or embed another full article.
export function excerpt(post, limit = 3000) {
  const id = post?.id;
  if (!validId(id)) return null;
  const author = handle(post);
  const raw = post.article?.preview_text || post.text;
  const text = typeof raw === "string" ? raw.trim() : "";
  const abbreviated = text.length > limit || !!post.article || post.truncated;
  const result = {id, url:link(id), author};
  if (hasBody(text)) {
    result.text = text.slice(0,limit).replace(/[\uD800-\uDBFF]$/,"");
    if (abbreviated) result.truncated = true;
  } else {
    result.unavailable = true;
  }
  return result;
}

export function references(post) {
  const refs = {};
  if (post.quote) {
    refs.quote = post.quote.id === post.id ? {unavailable:true} : excerpt(post.quote) ?? {unavailable:true};
  }
  const id = parentId(post);
  if (validId(id) && id !== post.id) {
    const author = typeof post.replying_to === "string" ? post.replying_to : post.replying_to?.screen_name;
    refs.reply_to = {id,author,url:link(id)};
  }
  return refs;
}

export const noThread = () => ({
  status:"unavailable", before:[], after:[], coverage:"未取得可核对的推文串，主帖的读取结果单独列出。"
});

export function threadContext(focus, items) {
  if (!Array.isArray(items) || !items.length || !handle(focus)) return {thread:noThread()};
  const byId = new Map([[focus.id,focus]]);
  for (const item of items) {
    if (validId(item?.id) && !byId.has(item.id)) byId.set(item.id,item);
  }

  const related = {};
  const parent = byId.get(parentId(focus));
  if (parent && !sameAuthor(parent,focus)) related.reply_to = excerpt(parent);

  const children = new Map();
  let ownPosts = 0;
  for (const item of byId.values()) {
    if (!sameAuthor(item,focus)) continue;
    ownPosts++;
    const prev = parentId(item);
    if (!validId(prev)) continue;
    if (!children.has(prev)) children.set(prev,[]);
    children.get(prev).push(item);
  }

  const before = [], after = [];
  const seen = new Set([focus.id]);
  let remaining = maxContext;
  let partial = false;
  function include(post, list) {
    if (seen.has(post.id) || seen.size > maxPosts) { partial = true; return false; }
    const summary = excerpt(post);
    const length = JSON.stringify(summary).length;
    if (length > remaining) { partial = true; return false; }
    remaining -= length;
    seen.add(post.id);
    list.push(summary);
    if (summary.unavailable || summary.truncated) partial = true;
    return true;
  }

  let current = focus;
  while (validId(parentId(current))) {
    const prev = byId.get(parentId(current));
    if (!prev) {
      const parentName = current.replying_to?.screen_name;
      if (typeof parentName === "string" && parentName.toLowerCase() === handle(focus).toLowerCase()) partial = true;
      break;
    }
    if (!sameAuthor(prev,focus) || !include(prev,before)) break;
    current = prev;
  }
  before.reverse();

  current = focus;
  while (children.has(current.id)) {
    const next = children.get(current.id);
    if (next.length !== 1) { partial = true; break; }
    if (!include(next[0],after)) break;
    current = next[0];
  }

  const status = partial || ownPosts > seen.size ? "partial" : seen.size === 1 ? "single" : "available";
  const coverage = {
    partial:"存在缺失、分叉或长度限制，只返回已核对的连续部分。",
    single:"本次未找到同一作者的连续发帖。",
    available:"按 before、主帖、after 的顺序阅读。仅包含上游提供且回复关系可核对的同作者帖子。"
  };
  return {...related,thread:{status,before,after,coverage:coverage[status]}};
}
