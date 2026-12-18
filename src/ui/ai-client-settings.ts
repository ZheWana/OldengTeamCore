import { FileSystemAdapter, Notice, type DataAdapter, type Setting } from "obsidian";
import { runCli } from "../ai-cli";
import { segments } from "./segments";
import type { TeamCoreSettings } from "../types";

type Provider = TeamCoreSettings["aiCliProvider"];
const modes = {mcp: "外部 MCP 协作", cli: "本机 CLI 流式直连"};
const providers = {claude: "Claude Code", opencode: "OpenCode", codex: "Codex", custom: "自定义"} satisfies Record<Provider,string>;
const probeLabel = "检测本机 CLI";
export const clientAliases = ["AI 协作模式", "MCP", "CLI", ...Object.values(modes), ...Object.values(providers),
  "本机 CLI 客户端", "提供商", "可执行文件路径", "附加参数", "高级覆盖", probeLabel, "aiClientMode", "aiCliProvider", "aiCliCommand", "aiCliExtraArgs"];

function providerIcon(button: HTMLButtonElement, key: Provider): void {
  const svg = button.createSvg("svg", {attr:{viewBox:"0 0 24 24", width:"16", height:"16", "aria-hidden":"true",
    fill:"none", stroke:"currentColor", "stroke-width":"2", "stroke-linecap":"round", "stroke-linejoin":"round"}});
  if (key === "claude") {
    for (let i=0; i<12; i++) svg.createSvg("path", {attr:{d:`M12 12 L11 ${i%3===0 ? 4 : 2}`, transform:`rotate(${i*30} 12 12)`, "stroke-width":"2.6"}});
  } else if (key === "opencode") {
    svg.createSvg("path", {attr:{d:"M4 2h16v20H4zM9 7v10h6V7z", fill:"currentColor", "fill-rule":"evenodd", stroke:"none"}});
    svg.createSvg("path", {attr:{d:"M9 12h6v5H9z", fill:"currentColor", opacity:"0.4", stroke:"none"}});
  } else if (key === "codex") {
    for (let i=0; i<6; i++) svg.createSvg("path", {attr:{d:"M12 8.5l5.6 3.2a5 5 0 0 0-8.65-5", transform:`rotate(${i*60} 12 12)`, "stroke-width":"1.8"}});
  } else {
    svg.createSvg("path", {attr:{d:"M4 5l7 7-7 7m9-1h7", "stroke-width":"2.4"}});
  }
}

export function renderAiClient(setting: Setting, adapter: DataAdapter, settings: TeamCoreSettings, save: ()=>Promise<void>): void {
  const row = setting.settingEl;
  row.addClass("tc-client-setting");
  const persist = () => { void save().catch(error=>new Notice(`保存设置失败：${String(error)}`)); };
  let panel: HTMLElement | undefined;

  function renderOptions(root: HTMLElement): void {
    root.empty();
    const key = settings.aiCliProvider;
    const custom = key === "custom";
    const controls = root.createDiv({cls:"tc-client-check"});
    const summary = controls.createDiv();
    const check = controls.createEl("button", {type:"button", text:probeLabel});
    let probing = false;
    const describe = () => {
      summary.empty();
      if (custom) summary.setText("程序从标准输入读取提示词，逐行输出 JSON 或纯文本。");
      else {
        summary.appendText("默认命令 ");
        summary.createEl("code", {text:key});
        if (settings.aiCliCommand.trim()) summary.appendText(" · 已使用自定义路径");
      }
      check.disabled = probing || (custom && !settings.aiCliCommand.trim());
    };
    const details = custom ? undefined : root.createEl("details");
    if (details) {
      details.open = !!(settings.aiCliCommand.trim() || settings.aiCliExtraArgs.trim());
      details.createEl("summary", {text:"高级覆盖：自定义路径与附加参数"});
    }
    const field = (name: string, prop: "aiCliCommand"|"aiCliExtraArgs", placeholder: string) => {
      const label = (details ?? root).createEl("label");
      label.createSpan({text:name});
      const input = label.createEl("input", {type:"text", placeholder});
      input.value = settings[prop];
      input.spellcheck = false;
      input.required = custom && prop==="aiCliCommand";
      input.oninput = () => { settings[prop]=input.value; describe(); persist(); };
    };
    field(custom ? "可执行文件路径（必填）" : "可执行文件路径（留空使用默认）", "aiCliCommand", custom ? "输入程序完整路径" : key);
    field("附加参数", "aiCliExtraArgs", "用空格分隔，含空格的参数用引号包裹");
    if (custom) root.append(controls);
    describe();
    check.onclick = async () => {
      if (!(adapter instanceof FileSystemAdapter)) return;
      const controller = new AbortController();
      const timer = window.setTimeout(()=>controller.abort(),8000);
      probing = check.disabled = true;
      try {
        await runCli(settings,adapter.getBasePath(),"",controller.signal,()=>{},undefined,true);
        if (check.isConnected) new Notice(`${providers[key]} 命令可用`);
      } catch (error) { if (check.isConnected) new Notice(controller.signal.aborted ? "检测超时，请检查命令路径" : String(error)); }
      finally { window.clearTimeout(timer); probing = false; describe(); }
    };
  }

  function renderPanel(): void {
    panel?.remove();
    if (settings.aiClientMode!=="cli") return;
    panel = row.createDiv({cls:"tc-client-panel"});
    segments(panel,providers,settings.aiCliProvider,key=>{
      settings.aiCliProvider=key;
      renderOptions(options);
      persist();
    },providerIcon);
    const options = panel.createDiv({cls:"tc-client-options"});
    renderOptions(options);
    panel.createDiv({cls:"tc-client-hint",text:"仅本机生效。问题和上下文会发送给所选客户端，确认改稿仍需本地 MCP 服务。"});
  }
  segments(setting.controlEl,modes,settings.aiClientMode,key=>{
    settings.aiClientMode=key;
    renderPanel();
    persist();
  });
  renderPanel();
}
