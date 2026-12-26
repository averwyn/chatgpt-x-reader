import {DurableObject} from "cloudflare:workers";
import reader from "./worker.js";
import {cloudRecognizer} from "./src/cloud/recognizer.js";

export class Recognition extends DurableObject {
  constructor(ctx,env) {
    super(ctx,env);
    this.service=cloudRecognizer(env.AI,ctx.storage.kv,env.AI_DAILY_NEURONS);
  }

  fetch(request) {
    return this.service.fetch(request);
  }
}

export default {
  fetch(request,env) {
    // Resolve the private object only on explicit OCR or speech requests.
    if (!env.AI || !env.RECOGNIZER || !Number(env.AI_DAILY_NEURONS)) return reader.fetch(request);
    const binding={parallelImages:true,fetch:req=>env.RECOGNIZER.getByName("x-reader").fetch(req)};
    return reader.fetch(request,{RECOGNIZER:binding});
  }
};
