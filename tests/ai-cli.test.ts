import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
import { cliArgs, cliPrompt, parseCliChunk, runCli, type CliStream } from "../src/ai-cli";
import { PromptQueue } from "../src/ai-events";
import { exportSettings, importSettings, mergeSettings } from "../src/config";
import { base64UrlDecodeBytes } from "../src/crypto";
import { decompressSync, strFromU8 } from "fflate/browser";

function parse(...rows: unknown[]) {
  const input=rows.map(row=>JSON.stringify(row)).join("\r\n");
  let state:CliStream={tail:""};
  const result=[];
  for (let i=0;i<input.length;i+=7) {
    const parsed=parseCliChunk(state,input.slice(i,i+7));
    state=parsed.state;
    result.push(...parsed.events);
  }
  return result.concat(parseCliChunk(state,"",true).events);
}

it("streams Claude deltas without replaying the assistant and result summaries",()=>{
  const events=parse(
    {type:"stream_event",event:{type:"content_block_delta",delta:{type:"thinking_delta",thinking:"概括"}}},
    {type:"stream_event",event:{type:"content_block_delta",delta:{type:"text_delta",text:"你好"}}},
    {type:"assistant",message:{content:[{type:"text",text:"你好"}]}},
    {type:"assistant",message:{content:[{type:"tool_use",name:"read_note"}]}},
    {type:"user",message:{content:[{type:"tool_result",tool_use_id:"r1"}]}},
    {type:"result",result:"你好"});
  expect(events.map(e=>e.type)).toEqual(["thinking","text","tool_use","tool_result","done"]);
  expect(events[1].text).toBe("你好");
});

it("reads OpenCode parts and Codex items including tool lifecycle",()=>{
  const events=parse({type:"reasoning",part:{type:"reasoning",text:"计划"}},
    {type:"tool_use",part:{type:"tool",tool:"read",state:{status:"completed"}}},
    {type:"text",part:{text:"完成"}},{type:"step_finish",part:{reason:"stop"}});
  expect(events.map(e=>e.type)).toEqual(["thinking","tool_result","text","done"]);
  expect(events[1].text).toContain("read");
  const codex=parse({type:"item.completed",item:{type:"reasoning",text:"检索"}},
    {type:"item.started",item:{type:"command_execution",command:"list"}},
    {type:"item.completed",item:{type:"mcp_tool_call",tool:"read_note",status:"completed"}},
    {type:"item.completed",item:{type:"agent_message",text:"这是一条消息"}},{type:"turn.completed"});
  expect(codex.map(e=>e.type)).toEqual(["thinking","tool_use","tool_result","text","done"]);
});

it("buffers partial lines, preserves paragraph breaks and handles generic JSONL",()=>{
  const first=parseCliChunk({tail:""},"开头\n\n下一");
  expect(first.events.map(e=>e.text).join("")).toBe("开头\n\n");
  expect(parseCliChunk(first.state,"段",true).events[0].text).toBe("下一段\n");
  expect(parse({type:"delta",delta:"海"},{type:"text",text:"浪"},{type:"thinking",text:"参考"},
    {type:"tool_use",name:"read"},{type:"tool_result",name:"read"},{type:"done"},{type:"error",message:"未登录"})
    .map(e=>e.type)).toEqual(["text","text","thinking","tool_use","tool_result","done","error"]);
  expect(cliArgs(String.raw`--file "C:\My Tools\demo.js" --mode 'a b'`)).toEqual(["--file",String.raw`C:\My Tools\demo.js`,"--mode","a b"]);
  expect(()=>cliArgs('"bad')).toThrow(/引号/);
});

it("keeps local event IDs addressable for edits without waking an external listener",()=>{
  const queue=new PromptQueue(()=>true), wake=vi.fn();
  queue.watch(wake);
  const {id}=queue.push("论文.pdf","解释图表",null,{bookPath:"论文.pdf",title:"论文",quote:"潮汐",page:7,imagePath:"clip.png"},true);
  const event=queue.get(id)!;
  const prompt=cliPrompt(event,[{event,reply:{message:"先前的回答"}}]);
  for (const fragment of ["论文.pdf","潮汐","clip.png",'"page":7',"先前的回答"]) expect(prompt).toContain(fragment);
  expect(queue.poll(false)).toEqual([]);
  expect(wake).not.toHaveBeenCalled();
  queue.push("note.md","外部协作",null);
  expect(wake).toHaveBeenCalledOnce();
});

it("persists CLI options only on this device",()=>{
  const settings=mergeSettings({aiClientMode:"cli",aiCliProvider:"custom",aiCliCommand:"local-only",aiCliExtraArgs:"demo.js"});
  expect(settings.aiClientMode).toBe("cli");
  const data=exportSettings(settings);
  const raw=strFromU8(decompressSync(base64UrlDecodeBytes(data.slice(4))));
  expect(raw).not.toMatch(/aiCli|local-only|demo\.js/);
  expect(importSettings(data,mergeSettings({}))).toMatchObject({aiClientMode:"mcp",aiCliProvider:"claude",aiCliCommand:"",aiCliExtraArgs:""});
});

const load=createRequire(import.meta.url);
const node={aiCliProvider:"custom" as const,aiCliCommand:process.execPath,aiCliExtraArgs:""};
it("runs a real subprocess with stdin and fragmented UTF-8 output",async()=>{
  const output:string[]=[];
  const script=`process.stdin.setEncoding("utf8");let text="";
    process.stdin.on("data",chunk=>text+=chunk);
    process.stdin.on("end",()=>{
      const bytes=Buffer.from(JSON.stringify({type:"text",text:text.trim()}));
      const split=bytes.indexOf("正")+1;
      process.stdout.write(bytes.subarray(0,split));
      setTimeout(()=>process.stdout.end(bytes.subarray(split)),20);
    })`;
  await runCli({...node,aiCliExtraArgs:`-e '${script}'`},process.cwd(),"正文",new AbortController().signal,e=>output.push(e.text),load);
  expect(output).toEqual(["正文"]);
});

it("aborts a running Node process on first output and waits for its exit",async()=>{
  const controller=new AbortController();
  let pid=0;
  const run=runCli({...node,aiCliExtraArgs:'-e "console.log(process.pid);setInterval(()=>{},1000)"'},process.cwd(),"测试",controller.signal,e=>{
    pid=Number(e.text);
    controller.abort();
  },load);
  await expect(run).rejects.toMatchObject({name:"AbortError"});
  expect(pid).toBeGreaterThan(0);
  expect(()=>process.kill(pid,0)).toThrow();
},10000);
