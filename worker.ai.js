import {DurableObject} from "cloudflare:workers";
import {cloudFetch,objectHandler} from "./src/cloud/entry.js";
import {createSileroVadKernel} from "@kuralle-syrinx/silero-vad/workers";
import decoder from "./src/cloud/decoder/aac_lc.wasm";
import {createDetector} from "./src/cloud/vad.js";

export class Recognition extends DurableObject {
  constructor(ctx,env) {
    super(ctx,env);
    this.service=objectHandler(env.AI,ctx.storage.kv,env.AI_DAILY_NEURONS,
      createDetector(decoder,createSileroVadKernel));
  }

  fetch(request) {
    return this.service.fetch(request);
  }
}

export default {fetch:cloudFetch};
