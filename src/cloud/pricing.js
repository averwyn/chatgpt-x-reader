// https://developers.cloudflare.com/workers-ai/platform/pricing/
// Neurons per audio minute. Do not infer these from rounded USD prices.
export const speechRates={standard:46.63,economy:41.14};
export const ocrReserve=120;
export const durationToleranceMs=1500;

export function speechCost(ms,mode="standard") {
  // Work in hundredths of a Neuron, then round up to the ledger's precision.
  return Math.ceil(ms*Math.round(speechRates[mode]*100)/6000)/1000;
}

export function speechReserve(ms,mode) {
  return speechCost(ms+durationToleranceMs,mode);
}
