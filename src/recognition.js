export const recognitionErrors = {
  daily_limit:"插件今天剩余的识别预算不足，请在 UTC 零点后再试。",
  quota_exhausted:"Cloudflare 账号今天的免费识别额度已用完，请在 UTC 零点后再试。",
  busy:"识别服务繁忙，请稍后重试。",
  model_unavailable:"当前账号无法使用所选识别模型。",
  not_configured:"当前服务未启用识别。",
  too_large:"媒体超过识别服务的单次限制。",
  unreliable_transcript:"低价转写出现异常重复、文字或时间戳，已丢弃结果。可改用标准模式，重新转写会另计用量。",
  unknown_duration:"无法确认视频时长，已跳过云端转写。"
};

// Call only an explicitly injected, private service binding. The MCP client
// supplies neither a model endpoint nor media bytes. No ambient network fallback.
export async function recognize(binding,task,bytes,mime,language,durationMs,mode,skipSilence,vad) {
  const url = new URL("https://recognizer.internal/"+task);
  if (language) url.searchParams.set("language",language);
  if (mode==="economy") url.searchParams.set("mode",mode);
  if (skipSilence===false) url.searchParams.set("skip_silence","false");
  else if (vad) url.searchParams.set("vad","true");
  const headers={"Content-Type":mime};
  if (Number.isSafeInteger(durationMs)) headers["X-Media-Duration-Ms"]=String(durationMs);
  const request = new Request(url,{method:"POST",redirect:"manual",
    headers,body:bytes,signal:AbortSignal.timeout(120000)});
  const response = await binding.fetch(request);
  if (!response.ok) {
    const body=await response.json().catch(()=>null);
    const error=new Error("Recognition failed");
    if (typeof body?.error==="string" && Object.hasOwn(recognitionErrors,body.error)) error.reason=body.error;
    throw error;
  }
  return response.json();
}

export async function recognizePictures(binding,images,files) {
  if (!binding) return {status:"not_configured",items:[],coverage:"当前服务未启用图片文字识别。"};
  if (!images.items.length) return {status:images.status,items:[],coverage:images.coverage};
  async function readImage(image,i) {
    const item = {index:image.index,kind:image.kind,article_block:image.article_block,status:"unavailable"};
    const file = files[i];
    if (!file) return {...item,error:image.error};
    try {
      const result = await recognize(binding,"ocr",file.bytes,file.mime);
      if (!Array.isArray(result.lines)) throw Error("Missing OCR lines");
      item.model = result.model;
      if (result.usage) item.usage=result.usage;
      const lines = result.lines.filter(line=>typeof line?.text==="string" && line.text.trim());
      const full = lines.map(line=>line.text.trim()).join("\n");
      item.text = full.slice(0,6000).replace(/[\uD800-\uDBFF]$/,"");
      item.confidence_available=lines.some(line=>Number.isFinite(line.confidence));
      if (item.confidence_available) {
        item.low_confidence_lines=lines.filter(line=>!Number.isFinite(line.confidence) || line.confidence<.8).length;
      }
      item.status = !item.text ? "no_text" : result.truncated || full.length>6000 ? "partial" : "available";
    } catch (err) { item.error = err.reason ?? "recognition_failed"; }
    return item;
  }
  const items=[];
  const width=binding.parallelImages===true ? 2 : 1;
  for (let i=0;i<images.items.length;i+=width) {
    const group=images.items.slice(i,i+width);
    items.push(...await Promise.all(group.map((image,j)=>readImage(image,i+j))));
  }
  const status = items.every(i=>i.status==="unavailable") ? "unavailable" :
    images.status==="partial" || items.some(i=>["partial","unavailable"].includes(i.status)) ? "partial" :
    items.every(i=>i.status==="no_text") ? "no_text" : "available";
  const reason=items.find(item=>Object.hasOwn(recognitionErrors,item.error))?.error;
  const coverage=recognitionErrors[reason] ?? (status==="unavailable" ? "未取得可识别的图片文字。" :
    "图片识别可能漏字或错行。可用 image_index 单独重读。");
  return {status,total:images.total,items,coverage};
}
