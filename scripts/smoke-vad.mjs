// Offline integration check with the same two Wasm modules as the Worker.
// Optionally pass a local recording starting with 2-3 seconds of speech.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {readFileSync} from "node:fs";
import {createSileroVadKernel} from "@kuralle-syrinx/silero-vad";
import {createDetector} from "../src/cloud/vad.js";
import {filterSilence} from "../src/cloud/aac.js";

const module=new WebAssembly.Module(readFileSync(new URL("../src/cloud/decoder/aac_lc.wasm",import.meta.url)));
const detect=createDetector(module,createSileroVadKernel);
function ffmpeg(args,input) {
  return execFileSync("ffmpeg",["-nostdin","-v","error",...args,"pipe:1"],
    {input,maxBuffer:16*1024*1024,windowsHide:true});
}

function fixture(voice) {
  const rate=48000;
  const inputs=["-f","lavfi","-i","anoisesrc=color=pink:r=48000:d=16:amplitude="+
    (voice ? "0.00008" : "0.067")+":seed=424"];
  // Keep the left channel noise-only and attenuate the right-channel voice.
  if (voice) inputs.push("-i",voice,"-filter_complex",
    "[0:a]pan=stereo|c0=c0|c1=c0[n];[1:a]atrim=end=3,asetpts=PTS-STARTPTS,volume=-50dB,"+
    "adelay=6000:all=1,pan=stereo|c0=0*c0|c1=c0[v];[n][v]amix=inputs=2:normalize=0[a]","-map","[a]");
  const raw=ffmpeg([...inputs,"-ar",String(rate),"-c:a","aac","-b:a","80k",
    "-movflags","empty_moov+default_base_moof","-frag_duration","3000000","-f","mp4"]);
  const decoded=ffmpeg(["-i","pipe:0","-ac","1","-f","s16le"],raw);
  const ms=Math.round(decoded.length/2*1000/rate);
  assert.equal(filterSilence(raw,"audio/mp4",ms),undefined);
  const output=filterSilence(raw,"audio/mp4",ms,detect);
  assert.equal(output?.vad?.status,"applied");
  if (voice) {
    assert.ok(output.silence.skipped_ms>3000 && output.silence.retained_ms>=3000);
    assert.ok(output.silence.intervals.every(g=>g.end_ms<=6000 || g.start_ms>=9000));
    assert.ok(output.vad.gain_db>0);
    const boosted=ffmpeg(["-i","pipe:0","-f","s16le"],output.bytes);
    assert.equal(boosted.length,output.silence.retained_ms*16*2*2);
    const economy=filterSilence(raw,"audio/mp4",ms,detect,false);
    assert.equal(economy.vad.gain_db,undefined);
    assert.equal(Buffer.from(economy.bytes.subarray(4,8)).toString(),"ftyp");
  } else {
    assert.equal(output.silence.retained_ms,0);
    assert.equal(output.bytes,undefined);
  }
  console.log(voice ? "quiet right-channel speech" : "pink noise",output.vad,output.silence);
}

fixture();
if (process.argv[2]) fixture(process.argv[2]);
