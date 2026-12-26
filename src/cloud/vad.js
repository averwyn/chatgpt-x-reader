// Only the cloud entry point supplies the precompiled Wasm modules. One
// synchronous call owns the AAC state. No raw samples survive the request.
const windowSize=512;
const sampleRate=16000;
const windowMs=32;

function decode(frames,{rate,channels,config},module) {
  if (rate<sampleRate || rate>48000 || frames.length*1024>61*rate) throw Error("Unsupported rate");
  const codec=new WebAssembly.Instance(module).exports;
  const input=codec.init(config);
  if (!input) throw Error("Unsupported codec");
  const data=Array.from({length:channels},()=>new Float32Array(frames.length*1024));
  let buffer,packet;
  for (let i=0;i<frames.length;i++) {
    if (buffer!==codec.memory.buffer) {
      buffer=codec.memory.buffer;
      packet=new Uint8Array(buffer,input,2048);
    }
    const raw=frames[i].data;
    packet.set(raw);
    if (codec.decode(raw.length)!==channels) throw Error("Invalid AAC packet");
    for (let c=0;c<channels;c++) {
      const ptr=codec.pcm(c);
      if (!ptr) throw Error("Missing channel");
      data[c].set(new Float32Array(codec.memory.buffer,ptr,1024),i*1024);
    }
  }
  return data;
}

// Integrate each output sample over its fractional input interval. Do
// not reset the resampling clock at packet boundaries (notably 44.1 kHz).
function resample(samples,rate,count) {
  const out=new Float32Array(count*windowSize);
  if (rate===sampleRate) {
    out.set(samples.subarray(0,out.length));
    return out;
  }
  const step=rate/sampleRate;
  const size=Math.min(out.length,Math.floor(samples.length/step));
  for (let i=0;i<size;i++) {
    const left=i*step,right=(i+1)*step;
    let j=Math.floor(left);
    let sum=(j+1-left)*samples[j++];
    while (j+1<=right) sum+=samples[j++];
    if (j<right) sum+=(right-j)*samples[j];
    out[i]=sum/step;
  }
  return out;
}

// Lift quiet passages on the analysis copy only. Smooth over adjacent
// windows to avoid large changes within a syllable. Never gate by loudness.
function normalize(pcm,count) {
  const levels=new Float32Array(count);
  for (let i=0;i<pcm.length;i++) {
    const v=Math.abs(pcm[i]);
    if (!Number.isFinite(v)) throw Error("Invalid PCM");
    if (v>levels[i>>9]) levels[i>>9]=v;
  }
  for (let i=0;i<count;i++) {
    let peak=0;
    for (let j=Math.max(i-5,0);j<=Math.min(i+5,count-1);j++) peak=Math.max(peak,levels[j]);
    const gain=Math.min(512,0.35/peak);
    if (gain>1) for (let j=i*windowSize;j<(i+1)*windowSize;j++) pcm[j]*=gain;
  }
  return Math.max(...levels);
}

// On extremely quiet recordings even the ASR provider's own speech
// detector can miss words. Apply one bounded gain, not the per-window
// analysis gain. Keep the channels and clock, without an AAC re-encode.
function boostedWav(channels,peak,duration,intervals) {
  const gain=Math.min(512,0.5/peak);
  const length=duration-intervals.reduce((n,g)=>n+g.end_ms-g.start_ms,0);
  const stride=channels.length*2;
  const size=length*16*stride;
  const bytes=new Uint8Array(44+size);
  const view=new DataView(bytes.buffer);
  const word=(i,x)=>view.setUint32(i,x,true);
  bytes.set(new TextEncoder().encode("RIFF    WAVEfmt "));
  word(4,36+size);
  word(16,16);
  word(20,1+65536*channels.length);
  word(24,sampleRate);
  word(28,sampleRate*stride);
  word(32,stride+65536*16);
  bytes.set(new TextEncoder().encode("data"),36);
  word(40,size);
  let pos=44,from=0;
  for (const gap of [...intervals,{start_ms:duration}]) {
    for (let i=from;i<gap.start_ms*16;i++) {
      for (let c=0;c<channels.length;c++) {
        view.setInt16(pos,Math.round(channels[c][i]*gain*32767),true);
        pos+=2;
      }
    }
    from=gap.end_ms*16;
  }
  return {bytes,gain_db:Math.round(20*Math.log10(gain))};
}

export function createDetector(module,createKernel) {
  return function detect(frames,track,duration) {
    const channels=decode(frames,track,module);
    const count=Math.ceil(duration/windowMs);
    const scores=new Float32Array(count);
    const kernel=createKernel();
    let peak=0;
    // Keep a signal even when downmixing would cancel it. Exact duplicate
    // channels can share scores, as can two silent channels.
    for (const samples of channels) {
      if (samples!==channels[0] && samples.every((s,i)=>s===channels[0][i])) continue;
      const pcm=resample(samples,track.rate,count);
      peak=Math.max(peak,normalize(pcm,count));
      kernel.reset();
      // Give the recurrent model two seconds of local background context.
      // Score the beginning again so no samples are lost to warm-up.
      for (let i=0;i<Math.min(count,64);i++) {
        kernel.processFloat32(pcm.subarray(i*windowSize,(i+1)*windowSize));
      }
      for (let i=0;i<count;i++) {
        const score=kernel.processFloat32(pcm.subarray(i*windowSize,(i+1)*windowSize));
        if (!(score>=0 && score<=1)) throw Error("Invalid VAD output");
        scores[i]=Math.max(scores[i],score);
      }
    }
    if (!peak) throw Error("Unexpected empty decode");
    // Only keep the PCM when a boost is useful. Never turn up a page
    // classified as background or an ambiguous low-confidence sound.
    if (peak<0.01 && scores.some(s=>s>=0.5)) {
      const pcm=channels.map(c=>resample(c,track.rate,count));
      return {scores,boost:intervals=>boostedWav(pcm,peak,duration,intervals)};
    }
    return {scores};
  };
}
