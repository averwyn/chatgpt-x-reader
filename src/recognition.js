// Call only an explicitly injected, private service binding. The MCP client
// supplies neither a model endpoint nor media bytes. No ambient network fallback.
export async function recognize(binding,task,bytes,mime,language) {
  const url = new URL("https://recognizer.internal/"+task);
  if (language) url.searchParams.set("language",language);
  const request = new Request(url,{method:"POST",redirect:"manual",
    headers:{"Content-Type":mime},body:bytes,signal:AbortSignal.timeout(120000)});
  const response = await binding.fetch(request);
  if (!response.ok) throw Error("Recognition failed");
  return response.json();
}

export async function recognizePictures(binding,images,files) {
  if (!binding) return {status:"not_configured",items:[],coverage:"当前服务未启用图片文字识别。"};
  if (!images.items.length) return {status:images.status,items:[],coverage:images.coverage};
  const items = [];
  for (const [i,image] of images.items.entries()) {
    const item = {index:image.index,kind:image.kind,article_block:image.article_block,status:"unavailable"};
    items.push(item);
    const file = files[i];
    if (!file) { item.error=image.error; continue; }
    try {
      const result = await recognize(binding,"ocr",file.bytes,file.mime);
      if (!Array.isArray(result.lines)) throw Error("Missing OCR lines");
      item.model = result.model;
      const lines = result.lines.filter(line=>typeof line?.text==="string" && line.text.trim());
      const full = lines.map(line=>line.text.trim()).join("\n");
      item.text = full.slice(0,6000).replace(/[\uD800-\uDBFF]$/,"");
      item.low_confidence_lines = lines.filter(line=>!Number.isFinite(line.confidence) || line.confidence<.8).length;
      item.status = !item.text ? "no_text" : result.truncated || full.length>6000 ? "partial" : "available";
    } catch { item.error = "recognition_failed"; }
  }
  const status = items.every(i=>i.status==="unavailable") ? "unavailable" :
    images.status==="partial" || items.some(i=>["partial","unavailable"].includes(i.status)) ? "partial" :
    items.every(i=>i.status==="no_text") ? "no_text" : "available";
  return {status,total:images.total,items,coverage:"文字来自图片识别，可能漏字或错行。低置信度行数见 low_confidence_lines。可用 image_index 单独重读。"};
}
