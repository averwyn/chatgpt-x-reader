import {createServer} from "node:http";
import {parseArgs} from "node:util";
import worker from "../worker.js";
import {localRecognizer} from "./recognition/local.mjs";

const env = {RECOGNIZER:localRecognizer()};
const address = "127.0.0.1:8787";
const endpoint = "http://"+address+"/mcp";
function call(body) {
  return worker.fetch(new Request(endpoint,{method:"POST",headers:{"content-type":"application/json"},body}),env);
}

async function readArgs() {
  if (process.argv.length>3) {
    const {positionals,values}=parseArgs({
      args:process.argv.slice(3),allowPositionals:true,
      options:{ocr:{type:"boolean"},speech:{type:"boolean"},comments:{type:"boolean"},
        language:{type:"string"},segment:{type:"string"},image:{type:"string"},video:{type:"string"}}
    });
    if (positionals.length!==1) throw Error("Supply one X post URL.");
    return {url:positionals[0],include_ocr:values.ocr,transcribe_if_missing:values.speech,
      speech_language:values.language,audio_segment:values.segment && Number(values.segment),
      image_index:values.image && Number(values.image),video_index:values.video && Number(values.video),
      ...(values.comments && {include_comments:true,comments_sort:"mixed",comments_pages:3})};
  }
  let input="";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) input+=chunk;
  return JSON.parse(input.replace(/^\uFEFF/,""));
}

if (process.argv[2]==="--read") {
  // One read from a URL with flags or JSON on stdin. Skip binary blocks.
  try {
    const args=await readArgs();
    const response=await call(JSON.stringify({jsonrpc:"2.0",method:"tools/call",id:1,
      params:{name:"read_x_post",arguments:args}}));
    const {result,error}=await response.json();
    if (error || result.isError) process.exitCode=1;
    console.log(JSON.stringify(error ?? JSON.parse(result.content[0].text),null,2));
  } finally { env.RECOGNIZER.close(); }
} else {
  const server=createServer(async (req,res)=>{
    const reject=code=>{res.writeHead(code); res.end();};
    // Do not expose the local CPU service to remote hosts or arbitrary web pages.
    if (req.headers.host!==address || req.headers.origin && req.headers.origin!=="http://"+address) return reject(403);
    if (req.url!=="/mcp") return reject(404);
    if (req.method!=="POST") return reject(405);
    if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? "")) return reject(415);
    try {
      const chunks=[];
      let bytes=0;
      for await (const chunk of req) {
        bytes+=chunk.length;
        if (bytes>32768) return reject(413);
        chunks.push(chunk);
      }
      const response=await call(Buffer.concat(chunks));
      res.writeHead(response.status,Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch { reject(500); }
  });
  server.listen(8787,"127.0.0.1",()=>console.log("X Reader local MCP",endpoint));
  for (const name of ["SIGINT","SIGTERM"]) process.once(name,()=>{
    server.close();
    env.RECOGNIZER.close();
  });
}
