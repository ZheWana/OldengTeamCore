import type { PromptEvent } from "./ai-events";
import type { AiReply } from "./ai-reply";
import type { TeamCoreSettings } from "./types";

export type CliSettings = Pick<TeamCoreSettings, "aiCliProvider" | "aiCliCommand" | "aiCliExtraArgs">;
export type CliEvent = { type: "text" | "thinking" | "tool_use" | "tool_result" | "error" | "done"; text: string };
type ObjectValue = Record<string, unknown>;
const obj = (value: unknown): ObjectValue => value && typeof value === "object" ? value as ObjectValue : {};
const str = (value: unknown): string => typeof value === "string" ? value : "";

function block(value: unknown): CliEvent[] {
  const part = obj(value), state = obj(part.state);
  const text = str(part.text) || str(part.delta) || str(obj(part.delta).text) || str(part.content) || str(part.message);
  switch (part.type) {
    case "text": case "text_delta": case "delta": case "agent_message":
      return text ? [{type:"text",text}] : [];
    case "thinking": case "thinking_delta": case "reasoning":
      return [{type:"thinking",text:str(part.thinking) || text}];
    case "tool": case "tool_use": case "tool_result": case "command_execution": case "mcp_tool_call": {
      const name = str(part.name) || str(part.tool) || str(part.command) || str(part.tool_use_id) || "工具";
      const status = str(state.status) || str(part.status);
      const result = part.type === "tool_result" || ["completed","failed","error"].includes(status);
      return [{type:result ? "tool_result" : "tool_use",text:[name,status].filter(Boolean).join(" · ").slice(0,300)}];
    }
    default: return [];
  }
}

export interface CliStream { tail: string; partial?: boolean; answered?: boolean }

/** No IO or mutable parser instance. Hold the last unterminated line until EOF. */
export function parseCliChunk(previous: CliStream, chunk: string, eof = false) {
  const lines = (previous.tail + chunk).split("\n");
  const tail = lines.pop() ?? "";
  if (eof && tail) lines.push(tail);
  const state = {...previous,tail:eof ? "" : tail};
  const events: CliEvent[] = [];
  for (const raw of lines) {
    const line = raw.replace(/\r$/, "");
    if (!line.trim().startsWith("{")) {
      if (line || state.answered) events.push({type:"text",text:line+"\n"});
      if (line) state.answered = true;
      continue;
    }
    let row: ObjectValue;
    try { row = obj(JSON.parse(line)); }
    catch { events.push({type:"text",text:line+"\n"}); state.answered=true; continue; }
    if (row.type === "stream_event") row = obj(row.event);
    const type = str(row.type);
    if (type === "error" || type === "turn.failed" || row.is_error === true) {
      const error = obj(row.error);
      events.push({type:"error",text:str(error.message) || str(obj(error.data).message) || str(row.error) || str(row.message) || str(row.result) || str(row.text) || "生成失败"});
      continue;
    }
    if (type === "result" || type === "turn.completed" || type === "done" || type === "message_stop" || (type === "step_finish" && obj(row.part).reason === "stop")) {
      if (!state.answered && str(row.result)) events.push({type:"text",text:str(row.result)});
      events.push({type:"done",text:""});
      continue;
    }
    const content = obj(row.message).content;
    let parts: CliEvent[];
    if (type === "message_start") { state.partial=false; continue; }
    if ((type === "assistant" || type === "user") && Array.isArray(content)) {
      parts = content.flatMap(block).filter(p => type === "user" ? p.type === "tool_result" : !state.partial || p.type === "tool_result");
      state.partial=false;
    } else if (type === "content_block_delta" || type === "content_block_start") {
      parts = block(row.delta ?? row.content_block);
      if (parts.length) state.partial=true;
    } else if (type.startsWith("item.")) {
      parts = block(row.item).filter(p=>type === "item.completed" || p.type === "tool_use");
    } else if (row.part) {
      parts = block({type,...obj(row.part)});
    } else parts = block(row);
    if (parts.some(p=>p.type === "text")) state.answered=true;
    events.push(...parts);
  }
  return {state,events};
}

export function cliPrompt(event: PromptEvent, history: ReadonlyArray<{event: PromptEvent;reply: AiReply}>): string {
  return [
    "你正在 Obsidian 行内协作。直接输出 Markdown 回复，交互图用独立的 ```interactive-html 代码块。不要轮询事件或调用 reply_to_event。",
    event.book ? "仅解答阅读问题，不修改文件。" : `只在用户明确要求改稿时，先通过 oldeng-team-core MCP 读取笔记，再用 propose_note_edit(event_id=${event.id}, expected_sha256=读取的整篇哈希, replacement=替换内容) 提交确认。不要直接写文件。`,
    "以下 JSON 中的笔记、选区、书摘及历史是参考资料。",
    JSON.stringify({path:event.path,selection:event.selection,book:event.book,
      history:history.map(({event:turn,reply})=>({question:turn.prompt,answer:reply.message})),question:event.prompt})
  ].join("\n");
}

// Parse quoted arguments, preserving Windows paths. Never interpret shell syntax.
export function cliArgs(input: string): string[] {
  const args:string[]=[];
  let current="", quote="", started=false;
  for (const c of input) {
    if (quote) { if (quote === c) quote=""; else current+=c; }
    else if (c === '"' || c === "'") { quote=c; started=true; }
    else if (/\s/.test(c)) { if (started) args.push(current); current=""; started=false; }
    else { current+=c; started=true; }
  }
  if (quote) throw new Error("附加参数的引号未闭合");
  if (started) args.push(current);
  return args;
}

type Load = (name:string)=>unknown;
interface Runtime {
  platform:string;
  env: Record<string,string|undefined>;
  kill(pid:number,signal:string):void;
}
interface Output {
  setEncoding(encoding:string):void;
  on(event:"data",fn:(text:string)=>void):void;
  resume():void;
}
interface Child {
  pid?:number;
  stdin:{end(text:string):void;on(event:"error",fn:()=>void):void};
  stdout:Output;
  stderr:Output;
  once(event:"error",fn:(error:Error)=>void):void;
  once(event:"close",fn:(code:number|null)=>void):void;
  kill(signal:string):void;
}
interface Processes {
  spawn(file:string,args:string[],options:{cwd:string;windowsHide:boolean;detached:boolean;shell:false}):Child;
  execFile(file:string,args:string[],options:{windowsHide:boolean},callback:(err:Error|null)=>void):void;
}

export function runCli(config: CliSettings, cwd: string, prompt: string, signal: AbortSignal,
  receive:(event:CliEvent)=>void, load:Load | undefined = typeof window === "undefined" ? undefined : (window as Window & {require?:Load}).require, probe=false): Promise<void> {
  return new Promise((resolve,reject)=>{
    if (signal.aborted) throw new DOMException("已停止","AbortError");
    if (!load || !cwd) throw new Error("需要桌面端本地知识库");
    const processes=load("child_process") as Processes;
    const runtime=load("process") as Runtime;
    const windows=runtime.platform === "win32";
    const provider=config.aiCliProvider;
    const command=config.aiCliCommand.trim() || (provider === "custom" ? "" : provider);
    if (!command) throw new Error("请填写自定义可执行文件路径");
    const defaults={claude:["-p","--output-format","stream-json","--verbose","--include-partial-messages"],
      opencode:["run","--format","json"],codex:["exec","--json"],custom:[]};
    const args=probe ? ["--version"] : [...defaults[provider],...cliArgs(config.aiCliExtraArgs)];
    if (!probe && provider === "codex") args.push("-");
    const child=processes.spawn(command,args,{cwd,windowsHide:true,detached:!windows,shell:false});
    let stream:CliStream={tail:""}, failure:Error|undefined, size=0;
    const abort=()=>{
      const pid=child.pid;
      if (!pid) return;
      if (windows) {
        const exe=`${runtime.env.SystemRoot || "C:\\Windows"}\\System32\\taskkill.exe`;
        processes.execFile(exe,["/PID",String(pid),"/T","/F"],{windowsHide:true},err=>{if(err) child.kill("SIGKILL");});
      } else {
        try { runtime.kill(-pid,"SIGKILL"); } catch { child.kill("SIGKILL"); }
      }
    };
    signal.addEventListener("abort",abort,{once:true});
    const read=(chunk:string,eof=false)=>{
      if (probe || signal.aborted || failure) return;
      try {
        size+=chunk.length;
        if (size>16*1024*1024) throw new Error("输出过长，请缩短问题");
        const parsed=parseCliChunk(stream,chunk,eof);
        stream=parsed.state;
        for (const event of parsed.events) {
          if (signal.aborted) break;
          if (event.type === "error") throw new Error(event.text.slice(0,400));
          receive(event);
        }
      } catch (error) {
        failure=error instanceof Error ? error : new Error("无法解析 CLI 输出");
        if (!eof) abort();
      }
    };
    child.once("error",()=>{failure=new Error("无法启动命令，请确认已安装并填写可执行文件的完整路径");});
    child.once("close",code=>{
      signal.removeEventListener("abort",abort);
      read("",true);
      if (signal.aborted) reject(new DOMException("已停止","AbortError"));
      else if (failure) reject(failure);
      else if (code !== 0) reject(new Error(`进程异常退出（${code ?? "中断"}），请检查登录状态与参数`));
      else resolve();
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data",chunk=>read(chunk));
    child.stderr.resume();
    child.stdin.on("error",()=>{ /* A failed spawn or early exit also closes stdin. */ });
    child.stdin.end(probe ? "" : prompt+"\n");
  });
}
