// FxEmbed uses Draft.js blocks. Entity keys are not array positions.
export function webUrl(value) {
  if (typeof value !== "string") return;
  try {
    const url = new URL(value);
    if (/^https?:$/.test(url.protocol) && !url.username && !url.password) return url.href;
  } catch { /* Ignore missing or malformed upstream URLs. */ }
}

function markdownUrl(url) {
  return url.replaceAll("(", "%28").replaceAll(")", "%29");
}

function inlineText(block, entities) {
  const text = block.text;
  if (!Array.isArray(block.entityRanges) || !block.entityRanges.length) return text;
  const chars = Array.from(text);
  const output = [];
  let start = 0;
  for (const {key,offset,length} of block.entityRanges) {
    const entity = entities.get(String(key));
    if (entity?.type !== "LINK" || !Number.isInteger(offset) || !Number.isInteger(length)
      || offset < start || length < 1 || offset + length > chars.length) continue;
    const href = webUrl(entity.data?.url);
    if (!href) continue;
    output.push(chars.slice(start,offset).join(""));
    const label = chars.slice(offset,offset + length).join("").replaceAll("]", "\\]");
    output.push("[" + label + "](" + markdownUrl(href) + ")");
    start = offset + length;
  }
  return output.join("") + chars.slice(start).join("");
}

const heading = {"header-one":"#", "header-two":"##", "header-three":"###", "header-four":"####"};

export function renderArticle(article) {
  if (!article) return null;
  const {blocks,entityMap} = article.content ?? {};
  const entities = new Map(Object.entries(entityMap ?? {}).map(([index,item]) =>
    [String(item?.key ?? index),item?.value ?? item]));
  const media = new Map();
  for (const item of article.media_entities ?? []) {
    const url = webUrl(item?.media_info?.original_img_url ?? item?.url);
    if (url) media.set(String(item.media_id ?? item.id), url);
  }

  const parts = [], illustrations = [];
  let previousType, number = 0, missing = 0, textBlocks = 0;
  const content = Array.isArray(blocks) ? blocks : [];
  for (const [index,block] of content.entries()) {
    if (typeof block?.text !== "string") { missing++; continue; }
    const type = block.type;
    let text = inlineText(block, entities).trim();
    if (type === "atomic") {
      const embeds = [];
      for (const range of block.entityRanges ?? []) {
        const entity = entities.get(String(range.key));
        if (entity?.type === "DIVIDER") embeds.push("---");
        if (entity?.type === "MEDIA") {
          for (const item of entity.data?.mediaItems ?? []) {
            const url = media.get(String(item.mediaId));
            if (url) {
              embeds.push("![Image](" + markdownUrl(url) + ")");
              illustrations.push({url,block:index+1});
            } else missing++;
          }
        }
      }
      if (!embeds.length && !text) missing++;
      text = embeds.join("\n\n") || text;
    } else {
      if (!text) continue;
      textBlocks++;
      if (Object.hasOwn(heading, type)) text = heading[type] + " " + text;
      if (type === "blockquote") text = "> " + text.replaceAll("\n", "\n> ");
      if (type === "unordered-list-item") text = "- " + text;
      if (type === "ordered-list-item") {
        number = previousType === type ? number + 1 : 1;
        text = number + ". " + text;
      }
    }
    if (!text) continue;
    const sameList = previousType === type && (type === "ordered-list-item" || type === "unordered-list-item");
    if (parts.length) parts.push(sameList ? "\n" : "\n\n");
    parts.push(text);
    previousType = type;
  }

  return {
    title: typeof article.title === "string" ? article.title.trim() : undefined,
    cover: webUrl(article.cover_media?.media_info?.original_img_url),
    media: [...media.values()],
    illustrations,
    markdown: textBlocks ? parts.join("") : "",
    blockCount: content.length,
    partial: missing > 0 || !textBlocks || !!article.truncated,
    preview: typeof article.preview_text === "string" ? article.preview_text.trim() : ""
  };
}
