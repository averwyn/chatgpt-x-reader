// Local implementation of the private RECOGNIZER binding. Node-only code
// stays outside the Cloudflare Worker bundle. One child reuses both CPU models.
import {spawn} from "node:child_process";
import {createInterface} from "node:readline";
import {fileURLToPath} from "node:url";

const engine = fileURLToPath(new URL("./engine.py",import.meta.url));
const python = fileURLToPath(new URL(process.platform==="win32"
  ? "../../work/recognition/Scripts/python.exe" : "../../work/recognition/bin/python",import.meta.url));

export function localRecognizer() {
  let child, active, idle, pending=0, queue=Promise.resolve();
  function stop() {
    clearTimeout(idle);
    const process = child;
    child = undefined;
    process?.kill();
    active?.(null);
  }
  function launch() {
    const proc = spawn(python,["-B","-u",engine],{stdio:["pipe","pipe","inherit"],windowsHide:true});
    child = proc;
    const fail = ()=>{ if (child===proc) stop(); };
    proc.once("error",fail);
    proc.once("exit",fail);
    proc.stdin.on("error",fail);
    createInterface({input:proc.stdout}).on("line",line=>{
      if (child===proc && active) active(line);
    });
  }
  async function execute(req) {
    const url = new URL(req.url);
    const task = url.pathname.slice(1);
    if (req.method!=="POST" || !["asr","ocr"].includes(task)) return new Response(null,{status:400});
    const data = Buffer.from(await req.arrayBuffer()).toString("base64");
    if (req.signal.aborted) return new Response(null,{status:408});
    clearTimeout(idle);
    if (!child) launch();
    const output = await new Promise(resolve=>{
      const timer = setTimeout(stop,110000);
      active = line=>{
        clearTimeout(timer);
        req.signal.removeEventListener("abort",stop);
        active = undefined;
        resolve(line);
      };
      req.signal.addEventListener("abort",stop,{once:true});
      child.stdin.write(JSON.stringify({task,data,language:url.searchParams.get("language")})+"\n");
    });
    idle = setTimeout(stop,90000);
    idle.unref();
    const result = output && JSON.parse(output);
    if (!result || result.error) return new Response(null,{status:503});
    return Response.json(result);
  }
  return {
    fetch(req) {
      if (pending>=10) return Promise.resolve(new Response(null,{status:429}));
      pending++;
      const next = queue.then(()=>execute(req)).finally(()=>{pending--;});
      queue = next.catch(()=>{});
      return next;
    },
    close:stop
  };
}
