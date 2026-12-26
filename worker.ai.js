import {DurableObject} from "cloudflare:workers";
import {cloudFetch,objectHandler} from "./src/cloud/entry.js";

export class Recognition extends DurableObject {
  constructor(ctx,env) {
    super(ctx,env);
    this.service=objectHandler(env.AI,ctx.storage.kv,env.AI_DAILY_NEURONS);
  }

  fetch(request) {
    return this.service.fetch(request);
  }
}

export default {fetch:cloudFetch};
