import assert from "node:assert/strict";
import test from "node:test";
import worker from "../worker.js";

const url = "https://x.com/one/status/42";
const photo = "https://pbs.twimg.com/media/photo.jpg";
const video = "https://video.twimg.com/ext_tw_video/51/";
const mp4 = video+"movie.mp4";
const master = video+"master.m3u8?tag=1";
const picture = {type:"photo",url:photo+"?name=orig",altText:"Map"};
const movie = {type:"video",url:mp4,thumbnail_url:photo,formats:[{url:mp4},{url:master,container:"m3u8"}]};
const post = {id:"42",text:"Main",author:{screen_name:"one"}};
const reply = (id,parent,author="two") => ({
  id, replying_to:{status:parent}, author:{screen_name:author}, text:"Reply "+id, likes:15
});
const jpg = Uint8Array.of(255,216,255,224,0,1,2,3,255,217);
const jpeg = () => new Response(jpg,{headers:{"Content-Type":"image/jpeg"}});
const playlist = '#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,NAME="en, auto-generated",LANGUAGE="en",URI="en.m3u8",CHARACTERISTICS="twitter.auto-generated"\n#EXT-X-STREAM-INF:BANDWIDTH=100\nmain.m3u8';
const vtt = "WEBVTT\n\nNOTE ignore\nnot a cue\n\n1\n00:00:01.200 --> 00:00:03.400 line:10%\n<v Joe>First &amp; second</v>\nline\n\n00:04.000 --> 00:05.220\nLast\n";

function fixture(t,media,routes={},extra={}) {
  const calls = [];
  t.mock.method(globalThis,"fetch",async (endpoint,init)=>{
    const u = new URL(endpoint);
    calls.push({url:u.href,redirect:init.redirect});
    if (u.href==="https://api.fxtwitter.com/2/status/42") return Response.json({status:{...post,media:{all:media},...extra}});
    const value = routes[u.href];
    if (typeof value==="function") return value();
    if (typeof value==="string") return new Response(value);
    if (value) return Response.json(value);
    return new Response(null,{status:503});
  });
  return {calls,async read(options={}) {
    const res = await worker.fetch(new Request("https://reader.test/mcp",{
      method:"POST",body:JSON.stringify({jsonrpc:"2.0",id:0,method:"tools/call",
        params:{name:"read_x_post",arguments:{url,...options}}})
    }));
    const {result,error} = await res.json();
    if (error) return error;
    return {body:JSON.parse(result.content[0].text),content:result.content,isError:result.isError};
  }};
}

test("extras require opt in and validate the arguments before fetching", async t=>{
  const f = fixture(t,[movie,picture]);
  for (const args of [{include_images:1},{include_comments:"true"},{include_subtitles:null},
    {comments_limit:21},{comments_limit:1.5},{comments_sort:"anything"},{comments_cursor:"?other=1"},
    {subtitle_language:"a/b"},{video_index:0},{image_index:-1}]) {
    assert.equal((await f.read(args)).code,-32602);
  }
  assert.equal(f.calls.length,0);
  const {body,content}=await f.read();
  assert.equal(f.calls.length,1);
  assert.equal(content.length,1);
  for (const key of ["images","subtitles","comments","videoPlaylists","contentBlocks"]) assert.ok(!(key in body));
  assert.ok(!JSON.stringify(body).includes(".m3u8"));
});

test("send actual deduplicated image blocks after JSON and preserve the author's alt text",async t=>{
  const f=fixture(t,[picture,picture,movie],{[photo+"?name=medium"]:jpeg});
  const {body,content}=await f.read({include_images:true});
  assert.equal(body.images.status,"available");
  assert.equal(body.images.items[0].content_index,1);
  assert.equal(body.images.items[0].alt,"Map");
  assert.equal(content.length,2);
  assert.equal(content[1].type,"image");
  assert.equal(content[1].mimeType,"image/jpeg");
  assert.deepEqual(Buffer.from(content[1].data,"base64"),Buffer.from(jpg));
  assert.ok(!JSON.stringify(body).includes(content[1].data));
  assert.equal(f.calls.length,2);
  assert.equal(f.calls[1].redirect,"manual");
});

test("images reject foreign origins, redirects, spoofed MIME and excessive bytes independently",async t=>{
  const photos=["https://pbs.twimg.com.fake.test/media/x.png",photo,photo+"2",photo+"3"].map(url=>({type:"photo",url}));
  const f=fixture(t,photos,{
    [photo+"?name=medium"]:()=>Response.redirect("https://test.invalid"),
    [photo+"2?name=medium"]:()=>new Response("html",{headers:{"Content-Type":"image/jpeg"}}),
    [photo+"3?name=medium"]:()=>new Response(new Uint8Array(850000),{headers:{"Content-Type":"image/jpeg"}})
  });
  const {body,content}=await f.read({include_images:true});
  assert.equal(body.status,"complete");
  assert.equal(body.images.status,"unavailable");
  assert.equal(content.length,1);
  assert.ok(f.calls.every(c=>c.redirect==="manual" && !c.url.includes("fake.test")));
  assert.equal(body.images.items.filter(i=>i.error).length,4);
});

test("image selection respects indices, limits requests, and skips video thumbnails",async t=>{
  const photos=Array.from({length:5},(_,i)=>({type:"photo",url:photo+i}));
  const f=fixture(t,[movie,...photos],{[photo+"1?name=medium"]:jpeg,[photo+"4?name=medium"]:jpeg});
  const first=await f.read({include_images:true});
  assert.equal(first.body.images.status,"partial");
  assert.equal(first.body.images.total,5);
  assert.equal(first.body.images.items.length,4);
  assert.equal(first.body.images.items[1].content_index,1);
  assert.equal(f.calls.length,5);
  const last=await f.read({include_images:true,image_index:5});
  assert.equal(last.body.images.items[0].index,5);
  assert.equal(last.body.images.status,"available");
  assert.equal(f.calls.at(-1).url,photo+"4?name=medium");
});

test("read a selected HLS WebVTT track, combine cues, strip tags and retain exact times",async t=>{
  const f=fixture(t,[movie],{
    [master]:playlist,
    [video+"en.m3u8"]:"#EXTM3U\n#EXTINF:4,\n/subtitles/a.vtt\n#EXTINF:3,\nb.vtt\n#EXT-X-ENDLIST",
    "https://video.twimg.com/subtitles/a.vtt":vtt,
    [video+"b.vtt"]:"WEBVTT\n\n00:04.000 --> 00:05.220\nLast\n\n00:06.000 --> 00:07.100\nEnd"
  });
  const {body:{subtitles:s}}=await f.read({include_subtitles:true,subtitle_language:"en"});
  assert.equal(s.status,"available");
  assert.equal(s.language,"en");
  assert.equal(s.auto_generated,true);
  assert.equal(s.cues.length,3);
  assert.deepEqual(s.cues[0],{start_ms:1200,end_ms:3400,text:"First & second\nline"});
  assert.equal(s.cues.at(-1).end_ms,7100);
  assert.ok(f.calls.every(c=>!c.url.includes("movie.mp4") && !c.url.includes("main.m3u8")));
});

test("no HLS track, absent language and inability to fetch are distinct",async t=>{
  const f=fixture(t,[movie],{[master]:playlist});
  const s=(await f.read({include_subtitles:true,subtitle_language:"zh"})).body.subtitles;
  assert.equal(s.status,"no_match");
  assert.deepEqual(s.languages,["en"]);
  assert.equal((await f.read({include_subtitles:true})).body.subtitles.status,"unavailable");
  assert.equal((await f.read({include_subtitles:true,video_index:2})).body.subtitles.status,"no_video");
});

test("never guess a transcript from post text, MP4 or video variants",async t=>{
  const f=fixture(t,[movie],{[master]:"#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900\nvideo.m3u8"});
  const {body}=await f.read({include_subtitles:true});
  assert.equal(body.subtitles.status,"no_track");
  assert.deepEqual(body.subtitles.cues,[]);
  assert.equal(f.calls.length,2);
});

test("untrusted playlist references are refused and partial captions remain useful",async t=>{
  const f=fixture(t,[movie],{[master]:playlist,[video+"en.m3u8"]:
    "#EXTM3U\na.vtt\nhttps://other.invalid/b.vtt\n//video.twimg.com:1234/c.vtt\nmovie.mp4\n#EXT-X-ENDLIST",
    [video+"a.vtt"]:vtt});
  const {body}=await f.read({include_subtitles:true});
  assert.equal(body.subtitles.status,"partial");
  assert.equal(body.subtitles.cues.length,2);
  assert.equal(f.calls.length,4);
  assert.ok(f.calls.every(c=>c.redirect==="manual"));
});

const commentsUrl = "https://api.fxtwitter.com/2/conversation/42?ranking_mode=";
test("replies must be connected to the exact post, distinct and separate from self-threads",async t=>{
  const f=fixture(t,[],{[commentsUrl+"likes"]:{status:post,thread:[post,reply("60","42","one")],
    replies:[reply("43","42"),reply("44","43","one"),reply("43","42"),reply("60","42","one"),
      reply("61","101"),reply("54","55"),reply("55","54"),reply("65","42")]}});
  const {body}=await f.read({include_comments:true});
  assert.equal(body.status,"complete");
  assert.equal(body.comments.status,"sample");
  assert.deepEqual(body.comments.items.map(p=>[p.id,p.parent_id,p.depth]),[["43","42",1],["44","43",2],["65","42",1]]);
  assert.equal(body.comments.items[1].author,"one");
  assert.equal(body.comments.items[1].likes,15);
  assert.equal(body.thread,undefined);
});

test("comment limits and cursors continue at the first unread reply, then request the next page",async t=>{
  const f=fixture(t,[],{
    [commentsUrl+"recency"]:{status:post,replies:[reply("43","42"),reply("44","42")],cursor:{bottom:"Next+/="}},
    [commentsUrl+"recency&cursor=Next%2B%2F%3D"]:{status:post,replies:[reply("45","42")]}
  });
  const args={include_comments:true,comments_sort:"recency",comments_limit:1};
  const seen=[];
  for (let i=0;i<3;i++) {
    const {body}=await f.read(args);
    seen.push(body.comments.items[0].id);
    args.comments_cursor=body.comments.next_cursor;
  }
  assert.deepEqual(seen,["43","44","45"]);
  assert.equal(args.comments_cursor,undefined);
});

test("bad comments and missing media cannot replace or downgrade a valid main post",async t=>{
  const f=fixture(t,[],{[commentsUrl+"likes"]:{status:{id:"99"},replies:[reply("43","42")]}});
  const {body,isError}=await f.read({include_comments:true,include_images:true,include_subtitles:true});
  assert.equal(body.text,"Main");
  assert.equal(isError,undefined);
  assert.equal(body.comments.status,"unavailable");
  assert.deepEqual(body.comments.items,[]);
  assert.equal(body.subtitles.status,"no_video");
  assert.equal(body.images.status,"no_images");
});

test("stop an exhausted comment page even if the service keeps issuing cursors",async t=>{
  const f=fixture(t,[],{[commentsUrl+"likes&cursor=page2"]:{status:post,replies:[],cursor:{bottom:"page3"}}});
  const {body}=await f.read({include_comments:true,comments_cursor:"0:page2"});
  assert.equal(body.comments.status,"empty");
  assert.equal(body.comments.next_cursor,undefined);
});

test("a large medium image retries at small size, without dropping a valid sibling",async t=>{
  const f=fixture(t,[picture,{type:"photo",url:photo+"2"}],{
    [photo+"?name=medium"]:()=>new Response(jpg,{headers:{"Content-Type":"image/jpeg","Content-Length":"900000"}}),
    [photo+"?name=small"]:jpeg,[photo+"2?name=medium"]:jpeg
  });
  const {body,content}=await f.read({include_images:true});
  assert.equal(body.images.status,"available");
  assert.equal(content.length,3);
  assert.deepEqual(body.images.items.map(p=>p.size),["small","medium"]);
  assert.equal(f.calls.length,4);
});

test("long captions continue at the first unread cue without gaps or repeats",async t=>{
  const lines=Array.from({length:90},(_,i)=>{
    const mm=String(Math.floor(i/60)).padStart(2,"0"),ss=String(i%60).padStart(2,"0");
    return mm+":"+ss+".001 --> "+mm+":"+ss+".900\n"+i+" "+"字".repeat(300);
  });
  const f=fixture(t,[movie],{[master]:playlist.replace("en.m3u8","en.vtt"),[video+"en.vtt"]:"WEBVTT\n\n"+lines.join("\n\n")});
  const first=(await f.read({include_subtitles:true})).body.subtitles;
  assert.equal(first.status,"partial");
  assert.equal(first.next_offset,first.cues.length);
  const next=(await f.read({include_subtitles:true,subtitle_offset:first.next_offset})).body.subtitles;
  assert.equal(next.next_offset,undefined);
  const all=[...first.cues,...next.cues];
  assert.deepEqual(all.map(c=>c.start_ms),lines.map((_,i)=>i*1000+1));
  assert.equal((await f.read({include_subtitles:true,subtitle_offset:100})).body.subtitles.status,"out_of_range");
  assert.equal((await f.read({subtitle_offset:-1})).code,-32602);
});

test("all extras work together when the video is missing a playlist",async t=>{
  const f=fixture(t,[picture,{...movie,formats:[]}],{[photo+"?name=medium"]:jpeg,
    [commentsUrl+"likes"]:{status:post,replies:[reply("123","42")]}});
  const {body,content}=await f.read({include_images:true,include_subtitles:true,include_comments:true});
  assert.equal(body.subtitles.status,"unavailable");
  assert.equal(body.images.status,"available");
  assert.equal(body.comments.items[0].id,"123");
  assert.equal(content[1].type,"image");
  assert.equal(f.calls.length,3);
});

test("a broken media source and partial VTT cues cannot hide the main post",async t=>{
  const f=fixture(t,[movie,{type:"photo",url:"https://pbs.twimg.com@bad.invalid/media/a.png"}],{
    [master]:playlist.replace("en.m3u8","en.vtt"),[video+"en.vtt"]:vtt+"\n00:12.000 --> 00:11.000\nInvalid"
  });
  const {body}=await f.read({include_images:true,include_subtitles:true});
  // The URL contains userinfo, so the adapter already discarded it.
  assert.equal(body.images.status,"no_images");
  assert.equal(body.subtitles.status,"partial");
  assert.equal(body.subtitles.cues.length,2);
  assert.equal(body.status,"complete");
  assert.ok(f.calls.every(c=>!c.url.includes("bad.invalid")));
});
