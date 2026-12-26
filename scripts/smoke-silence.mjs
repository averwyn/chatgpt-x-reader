// Optional, offline codec check. FFmpeg is only used here to create and
// independently decode fixtures. No account, AI calls or media files needed.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {filterSilence} from "../src/cloud/aac.js";

function ffmpeg(args,input) {
  return execFileSync("ffmpeg",["-nostdin","-v","error",...args,"pipe:1"],
    {input,maxBuffer:24*1024*1024,windowsHide:true});
}
const pcm=input=>ffmpeg(["-i","pipe:0","-f","f32le"],input);
for (const [name,rate,filter,channels] of [
  ["silence",44100,"volume=0",2],
  ["background",44100,"volume=-55dB",2],
  ["brief sound",32000,"volume=0:enable='not(between(t,8,8.3))',volume=-42dB",1],
  ["right channel",48000,"volume=0:enable='between(t,3,12)',pan=stereo|c0=0*c0|c1=c0",2]
]) {
  const raw=ffmpeg(["-f","lavfi","-i","anoisesrc=r="+rate+":d=16:seed=1234",
    "-af",filter,"-ac",String(channels),"-c:a","aac","-b:a","64k",
    "-movflags","empty_moov+default_base_moof","-frag_duration","3000000","-f","mp4"]);
  const original=pcm(raw),width=channels*4;
  const ms=Math.round(original.length*1000/width/rate);
  const audio=filterSilence(raw,"audio/mp4",ms);
  if (name==="background") {
    assert.equal(audio,undefined);
    console.log(name,"unchanged");
    continue;
  }
  assert.ok(audio?.silence.skipped_ms>5000,name);
  const kept=[];
  let previous=0;
  const offset=t=>t===ms ? original.length : Math.round(t*rate/1024000)*1024*width;
  for (const gap of audio.silence.intervals) {
    const start=offset(gap.start_ms),end=offset(gap.end_ms);
    kept.push(original.subarray(previous,start));
    for (let i=start;i<end;i+=4) assert.ok(original.readFloatLE(i)===0,"removed nonzero PCM");
    previous=end;
  }
  kept.push(original.subarray(previous));
  const actual=audio.bytes ? pcm(audio.bytes) : Buffer.alloc(0);
  assert.ok(actual.equals(Buffer.concat(kept)),"retained PCM changed");
  assert.equal(actual.length===0,name==="silence");
  console.log(name,"skipped",audio.silence.skipped_ms,"ms, retained PCM matches exactly");
}
