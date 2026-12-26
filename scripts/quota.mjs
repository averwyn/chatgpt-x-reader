// Offline estimate only. No Cloudflare login, X fetch or AI inference.
import {readFileSync} from "node:fs";
import {parseArgs} from "node:util";
import {ocrReserve,speechCost,speechRates,speechReserve as held} from "../src/cloud/pricing.js";

const {values}=parseArgs({options:{minutes:{type:"string",default:"60"},"per-image":{type:"string"}}});
const minutes=Number(values.minutes);
// One chart and three article images from smoke:cpu, first reads only.
const samples=[10.028,14.219,3.728,3.555];
const image=Number(values["per-image"] ?? samples.reduce((a,b)=>a+b)/samples.length);
const config=readFileSync(new URL("../wrangler.ai.toml",import.meta.url),"utf8");
const limit=Number(/^AI_DAILY_NEURONS\s*=\s*"?(\d+)"?\s*$/m.exec(config)?.[1]);
if (!Number.isSafeInteger(minutes) || minutes<0 || minutes>1440 || !(image>0 && image<=ocrReserve) ||
    !Number.isInteger(limit) || limit<0 || limit>10000) {
  console.error("请检查每日预算、分钟数（0～1440 的整数）和平均每图 Neurons（大于 0 且不超过 "+ocrReserve+"）。");
  process.exit(1);
}

// The sample's HLS playlist has 3 s fragments and 16 fragments per call.
// Standard reconciles to the reported duration. Without usage, economy
// retains the guard on every batch. OCR runs serially after speech.
const batch=48000;
const charge=(ms,mode)=>mode==="economy" ? held(ms,mode) : speechCost(ms,mode);
function capacity(budget,plugin) {
  function audio(mode) {
    if (!plugin) return Math.floor(budget/speechRates[mode]);
    const first=held(batch,mode);
    const count=budget<first ? 0 : 1+Math.floor((budget-first)/charge(batch,mode));
    return Math.floor(count*batch/60000);
  }
  function images(remaining) {
    if (!plugin) return Math.floor(remaining/image);
    return remaining<ocrReserve ? 0 : 1+Math.floor((remaining-ocrReserve)/image);
  }
  function mixed(mode) {
    const ms=minutes*60000;
    if (!ms) return images(budget);
    if (!plugin) return speechCost(ms,mode)>budget ? "超出" : images(budget-speechCost(ms,mode));
    const last=ms%batch || batch;
    const remaining=budget-(ms-last)/batch*charge(batch,mode);
    return remaining<held(last,mode) ? "超出" : images(remaining-charge(last,mode));
  }
  console.log([plugin ? "插件预算" : "账号理论",budget,audio("standard"),audio("economy"),
    images(budget),mixed("standard"),mixed("economy")].join(" | "));
}
console.log("按每图 "+image+" Neurons 估算。混合用量先转写 "+minutes+" 分钟，再逐张识别图片。");
console.log("范围 | Neurons | 仅标准(分) | 仅低价(分) | 仅图片(张) | 标准后余图(张) | 低价后余图(张)");
capacity(10000,false);
capacity(limit,true);
console.log("按 48 秒一批，插件计入预留量。假设无缓存、失败或其他业务消耗。");
