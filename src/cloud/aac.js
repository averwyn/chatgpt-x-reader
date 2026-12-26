// Restricted MP4 reader for the cloud silence filter. A layout we cannot
// prove safe is passed unchanged to the existing speech decoder.
function check(ok) {
  if (!ok) throw Error("Unsupported AAC layout");
}

// AAC-LC raw_data_block with a single channel element or channel pair.
// Require no bands or only ZERO_HCB sections on *both* channels, no
// pulse/TNS/gain control and an explicit END. Low bitrate is not silence.
function silentFrame(frame,channels) {
  let bit=0;
  function read(n) {
    if (bit+n>frame.length*8) return -1;
    let value=0;
    for (let i=0;i<n;i++,bit++) value=value*2+((frame[bit>>3]>>(7-(bit&7)))&1);
    return value;
  }
  function element() {
    let type=read(3);
    while (type===6) { // FIL: only ordinary padding / encoder identification
      let count=read(4);
      if (count===15) count=14+read(8);
      if (count<0 || bit+count*8>frame.length*8) return -1;
      if (count) {
        const extension=read(4);
        if (extension!==0 && extension!==1) return -1;
        bit+=count*8-4;
      }
      type=read(3);
    }
    return type;
  }
  function windowInfo() {
    if (read(1)!==0) return;
    const short=read(2)===2;
    read(1); // window shape
    const bands=read(short ? 4 : 6);
    if (bands<0) return;
    let groups=1;
    if (short) {
      const mask=read(7);
      if (mask<0) return;
      for (let i=0;i<7;i++) if (!(mask&(1<<i))) groups++;
    } else if (read(1)!==0) return; // predictor
    return {bands,groups,width:short ? 3 : 5};
  }
  function emptySections({bands,groups,width}) {
    for (let group=0;group<groups;group++) {
      let remaining=bands;
      while (remaining>0) {
        if (read(4)!==0) return false; // only ZERO_HCB, including X's five-band stereo frames
        let count=0,extra;
        do {
          extra=read(width);
          if (extra<0) return false;
          count+=extra;
        } while (extra===(1<<width)-1);
        if (!count || count>remaining) return false;
        remaining-=count;
      }
    }
    return true;
  }
  if (element()!==channels-1 || read(4)!==0) return false;
  const common=channels===2 && read(1)===1;
  const shared=common && windowInfo();
  if (common && (!shared || read(2)!==0)) return false;
  for (let ch=0;ch<channels;ch++) {
    if (read(8)<0) return false;
    const info=shared || windowInfo();
    if (!info || !emptySections(info) || read(3)!==0) return false;
  }
  const end=element();
  const padding=frame.length*8-bit;
  return end===7 && padding>=0 && padding<8 && read(padding)===0;
}

function children(bytes) {
  const boxes=[];
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.length);
  for (let p=0;p<bytes.length;) {
    const size=view.getUint32(p);
    check(size>=8 && size<=bytes.length-p && boxes.length<256);
    const type=String.fromCharCode(...bytes.subarray(p+4,p+8));
    boxes.push({type,offset:p,data:bytes.subarray(p+8,p+size)});
    p+=size;
  }
  return boxes;
}

function one(boxes,type) {
  const matches=boxes.filter(b=>b.type===type);
  check(matches.length===1);
  return matches[0].data;
}

function u32(bytes,p=0) {
  return new DataView(bytes.buffer,bytes.byteOffset,bytes.length).getUint32(p);
}

// Parse descriptor lengths, including the four-byte form used by FFmpeg.
function descriptor(bytes,p,tag) {
  check(bytes[p++]===tag);
  let length=0;
  for (let i=0;i<4 && p<bytes.length;i++) {
    const b=bytes[p++];
    length=length*128+(b&127);
    if (!(b&128)) {
      check(p+length<=bytes.length);
      return bytes.subarray(p,p+length);
    }
  }
  throw Error("Invalid descriptor");
}

function audioTrack(movie) {
  const tracks=[];
  for (const box of movie.filter(b=>b.type==="trak")) {
    const track=children(box.data);
    const media=children(one(track,"mdia"));
    if (u32(one(media,"hdlr"),8)!==0x736f756e) continue; // soun
    const tkhd=one(track,"tkhd"),mdhd=one(media,"mdhd");
    check(tkhd[0]<=1 && mdhd[0]<=1);
    const id=u32(tkhd,tkhd[0] ? 20 : 12);
    const scale=u32(mdhd,mdhd[0] ? 20 : 12);
    const table=children(one(children(one(media,"minf")),"stbl"));
    const stsd=one(table,"stsd");
    check(u32(stsd,4)===1);
    const mp4a=one(children(stsd.subarray(8)),"mp4a");
    check(u32(mp4a,4)===1 && u32(mp4a,8)===0);
    const es=descriptor(one(children(mp4a.subarray(28)),"esds"),4,3);
    check(es[2]===0);
    const decoder=descriptor(es,3,4);
    check(decoder[0]===0x40 && decoder[1]===0x15);
    const asc=descriptor(decoder,13,5);
    const rate=[96000,88200,64000,48000,44100,32000,24000,22050,16000,12000,11025,8000][(asc[0]&7)*2+(asc[1]>>7)];
    const channels=(asc[1]>>3)&15;
    check(asc[0]>>3===2 && (asc[1]&7)===0 && (channels===1 || channels===2));
    check(asc.length===2 || (asc.length===5 && asc[2]===0x56 && asc[3]===0xe5 && asc[4]===0));
    check(rate && (u32(mp4a,24)>>>16)===rate && scale>0 && Number.isInteger(scale*1024/rate));
    tracks.push({id,scale,channels,table,step:scale*1024/rate,rate,config:asc[0]*256+asc[1]});
  }
  check(tracks.length===1);
  return tracks[0];
}

function fragments(boxes,movie,track) {
  const {id,scale,step,channels,table}=track;
  check(movie.filter(b=>b.type==="trak").length===1 && u32(one(table,"stsz"),8)===0);
  const defaults=one(children(one(movie,"mvex")),"trex");
  check(u32(defaults,4)===id && u32(defaults,8)===1);
  const frames=[];
  let ticks=0,expected;
  const media=boxes.filter(b=>b.type==="moof" || b.type==="mdat");
  for (let i=0;i<media.length;i+=2) {
    const moof=media[i],mdat=media[i+1];
    check(moof.type==="moof" && mdat?.type==="mdat");
    const traf=children(one(children(moof.data),"traf"));
    const head=one(traf,"tfhd"),time=one(traf,"tfdt"),run=one(traf,"trun");
    const flags=u32(head);
    check((flags&~0x3a)===0x20000 && u32(head,4)===id && time[0]<=1);
    let p=8;
    if (flags&2) {check(u32(head,p)===1);p+=4;}
    const duration=flags&8 ? u32(head,p) : u32(defaults,12);
    if (flags&8) p+=4;
    const size=flags&16 ? u32(head,p) : u32(defaults,16);
    const base=time[0] ? u32(time,4)*4294967296+u32(time,8) : u32(time,4);
    check(Number.isSafeInteger(base) && (expected===undefined || base===expected));
    const fields=u32(run),count=u32(run,4);
    check((fields&~0x300)===1 && count>0 && frames.length+count<=6000);
    check(moof.offset+u32(run,8)===mdat.offset+8);
    let pos=0;
    p=12;
    expected=base;
    for (let j=0;j<count;j++) {
      const delta=fields&256 ? u32(run,p) : duration;
      if (fields&256) p+=4;
      const length=fields&512 ? u32(run,p) : size;
      if (fields&512) p+=4;
      check(delta===step || (delta>0 && delta<step && i+2===media.length && j===count-1));
      check(length>0 && pos+length<=mdat.data.length);
      const data=mdat.data.subarray(pos,pos+length);
      frames.push({data,delta,start:Math.round(ticks*1000/scale),silent:silentFrame(data,channels)});
      pos+=length;
      ticks+=delta;
      expected+=delta;
    }
    check(p===run.length && pos===mdat.data.length);
  }
  return {frames,duration:Math.round(ticks*1000/scale)};
}

// Keep the audio configuration and encoded packets verbatim. Generate one
// self-contained fragment with new offsets and a continuous decode clock.
function pack(boxes,id,frames) {
  const ftyp=one(boxes,"ftyp"),moov=one(boxes,"moov");
  const moofSize=84+8*frames.length;
  const payload=frames.reduce((sum,f)=>sum+f.data.length,0);
  const buffer=new Uint8Array(16+ftyp.length+moov.length+moofSize+8+payload);
  const view=new DataView(buffer.buffer);
  let pos=0;
  function word(n) {view.setUint32(pos,n);pos+=4;}
  function append(data) {buffer.set(data,pos);pos+=data.length;}
  function header(type,length) {
    word(length);
    for (const letter of type) buffer[pos++]=letter.charCodeAt(0);
  }
  header("ftyp",ftyp.length+8);append(ftyp);
  header("moov",moov.length+8);append(moov);
  header("moof",moofSize);
  header("mfhd",16);word(0);word(1);
  header("traf",moofSize-24);
  header("tfhd",16);word(0x20000);word(id);
  header("tfdt",16);word(0);word(0);
  header("trun",20+8*frames.length);word(0x301);word(frames.length);word(moofSize+8);
  for (const frame of frames) {word(frame.delta);word(frame.data.length);}
  header("mdat",payload+8);
  for (const frame of frames) append(frame.data);
  check(pos===buffer.length);
  return buffer;
}

// For a progressive MP4 (possibly interleaved with video) only accept
// complete silence. Do not rewrite its edit lists or its video timeline.
function progressiveSilent(bytes,boxes,{table,channels,scale,step},ms) {
  const data=one(boxes,"mdat"),sizes=one(table,"stsz"),offsets=one(table,"stco"),runs=one(table,"stsc");
  const count=u32(sizes,8),chunks=u32(offsets,4),entries=u32(runs,4);
  check(count>0 && count<=9000 && Math.abs(count*step*1000/scale-ms)<180);
  check(chunks>0 && chunks<=count && entries>0 && entries<=chunks && u32(runs,8)===1);
  check(offsets.length===8+4*chunks && runs.length===8+12*entries);
  const fixed=u32(sizes,4);
  check(sizes.length===12+(fixed ? 0 : count*4));
  let index=0,entry=0,last=data.byteOffset-bytes.byteOffset;
  const end=last+data.length;
  for (let i=0;i<chunks;i++) {
    if (entry+1<entries && u32(runs,20+entry*12)===i+1) entry++;
    const length=u32(runs,12+entry*12);
    let pos=u32(offsets,8+4*i);
    check(u32(runs,16+entry*12)===1 && length>0 && index+length<=count && pos>=last);
    for (let j=0;j<length;j++,index++) {
      const size=fixed || u32(sizes,12+4*index);
      check(size && pos+size<=end);
      if (!silentFrame(bytes.subarray(pos,pos+size),channels)) return false;
      pos+=size;
    }
    last=pos;
  }
  return index===count && entry+1===entries;
}

function cuts(frames,duration,background) {
  const time=i=>i===frames.length ? duration : frames[i].start;
  const removable=i=>background ? background[i] : frames[i].silent;
  const result=[];
  let available=duration-3000; // Leave enough context even for a single short word.
  for (let i=0;i<frames.length;) {
    if (!removable(i)) {i++;continue;}
    const from=i;
    while (i<frames.length && removable(i)) i++;
    if (time(i)-time(from)<(background ? 3000 : 1500)) continue;
    let a=from,b=i;
    if (from>0) while (a<b && time(a)-time(from)<(background ? 900 : 500)) a++;
    if (i<frames.length) while (a<b && time(i)-time(b)<(background ? 1200 : 500)) b--;
    while (a<b && time(b)-time(a)>available) {
      if (from===0) b--;
      else a++;
    }
    if (time(b)-time(a)<1000) continue;
    available-=time(b)-time(a);
    result.push({start_ms:time(a),end_ms:time(b)});
  }
  return result;
}

function voiceCuts(frames,duration,scores) {
  check(scores.length===Math.ceil(duration/32));
  for (const score of scores) check(Number.isFinite(score) && score>=0 && score<=1);
  // A possible speaker but no confident speech anywhere in the batch is
  // a warning sign for masking. Other phrases can score near zero under
  // the same noise. Fall back to digital silence only for the entire page.
  const peak=Math.max(...scores);
  if (peak>=0.5 && peak<0.9) return;
  // Protect a whole packet for even one uncertain 32 ms window, including
  // the last partial window. The threshold favours retaining faint voices.
  const background=frames.map((frame,i)=>{
    const end=frames[i+1]?.start ?? duration;
    for (let j=Math.floor(frame.start/32);j*32<end;j++) if (scores[j]>=0.08) return false;
    return true;
  });
  if (background.every(Boolean)) return [{start_ms:0,end_ms:duration,reason:"vad"}];
  return cuts(frames,duration,background).map(gap=>({...gap,reason:"vad"}));
}

export function filterSilence(bytes,mime,ms,detect,allowBoost=true) {
  try {
    const boxes=children(bytes);
    const movie=children(one(boxes,"moov"));
    const track=audioTrack(movie);
    const silent={silence:{skipped_ms:ms,retained_ms:0,intervals:[{start_ms:0,end_ms:ms}]}};
    if (mime==="video/mp4") {
      if (boxes.some(b=>b.type==="moof") || movie.some(b=>b.type==="mvex")) return;
      return progressiveSilent(bytes,boxes,track,ms) ? silent : undefined;
    }
    const {frames,duration}=fragments(boxes,movie,track);
    if (!frames.length || Math.abs(duration-ms)>80) return;
    if (frames.every(f=>f.silent)) return silent;
    let intervals=cuts(frames,duration);
    let vad,boosted;
    if (detect) {
      if (duration<4000) vad={status:"short"};
      else try {
        const {scores,boost}=detect(frames,track,duration);
        const candidates=voiceCuts(frames,duration,scores);
        // The two plans may overlap. Keep the better complete edit plan,
        // never sum overlapping gaps or eat into the minimum speech context.
        const length=list=>list.reduce((total,g)=>total+g.end_ms-g.start_ms,0);
        if (!candidates) vad={status:"uncertain"};
        else if (length(candidates)>length(intervals)) {
          intervals=candidates;
          vad={status:"applied"};
        } else vad={status:"unchanged"};
        if (allowBoost && boost && length(intervals)<duration) {
          boosted=boost(intervals);
          vad.gain_db=boosted.gain_db;
        }
      } catch {
        intervals=cuts(frames,duration);
        boosted=undefined;
        vad={status:"unavailable"};
      }
    }
    if (!intervals.length) return vad ? {vad,bytes:boosted?.bytes} : undefined;
    const kept=frames.filter(f=>!intervals.some(c=>c.start_ms<=f.start && f.start<c.end_ms));
    if (intervals.at(-1).end_ms===duration) intervals.at(-1).end_ms=ms;
    const skipped_ms=intervals.reduce((sum,c)=>sum+c.end_ms-c.start_ms,0);
    const silence={intervals,skipped_ms,retained_ms:ms-skipped_ms};
    return {bytes:boosted?.bytes ?? (kept.length ? pack(boxes,track.id,kept) : undefined),silence,vad};
  } catch {
    // A missing field or unfamiliar codec must never suppress recognition.
    return undefined;
  }
}

export function spliceTimes(silence) {
  let removed=0;
  const times=[];
  for (const gap of silence.intervals) {
    const t=gap.start_ms-removed;
    if (t>0 && t<silence.retained_ms) times.push(t);
    removed+=gap.end_ms-gap.start_ms;
  }
  return times;
}

// At an edit boundary, the end of a previous cue maps to the left of
// the cut, while the start of the next cue belongs to its right.
export function restoreTiming(output,silence) {
  const {retained_ms,skipped_ms,intervals}=silence;
  if (Math.abs(output.duration_ms-retained_ms)>250) throw Error("Incomplete compacted audio");
  function original(ms,ending=false) {
    let t=Math.min(ms,retained_ms);
    for (const gap of intervals) {
      if (t<gap.start_ms || (ending && t===gap.start_ms)) break;
      t+=gap.end_ms-gap.start_ms;
    }
    return t;
  }
  const seams=spliceTimes(silence);
  const cues=output.cues.map(cue=>{
    let start=cue.start_ms,end=cue.end_ms;
    // Each interior join has at least 500 ms of context on each side.
    // Trim a small timing overhang, never split or duplicate words.
    for (const t of seams) {
      if (start<t && t<end) {
        if (end-t<=400 && t-start>400) end=t;
        else if (t-start<=400 && end-t>400) start=t;
      }
    }
    const start_ms=original(start),end_ms=original(end,true);
    check(end_ms>start_ms);
    return {start_ms,end_ms,text:cue.text};
  });
  const omitted_from_ms=output.omitted_from_ms===undefined ? undefined : original(output.omitted_from_ms);
  return {...output,duration_ms:retained_ms+skipped_ms,cues,omitted_from_ms,silence};
}
