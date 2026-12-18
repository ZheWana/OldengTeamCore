import { Platform } from "obsidian";
import { desktopModule } from "./external-pdf";

export const pdfMenuKey = "HKCU\\Software\\Classes\\SystemFileAssociations\\.pdf\\shell\\OldengTeamCorePDF";
export const epubMenuKey = "HKCU\\Software\\Classes\\SystemFileAssociations\\.epub\\shell\\OldengTeamCoreEPUB";
const menuKeys=[pdfMenuKey,epubMenuKey];

export function pdfMenuCommand(vault:string):string {
  // Explorer expands %1 even inside a URL-encoded vault name. Store only base64
  // in the script. The final argument is data, never PowerShell source: the
  // trailing comment protects it from -Command joining its arguments.
  const name=btoa(String.fromCharCode(...new TextEncoder().encode(vault)));
  const script=`$v=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${name}'));`+
    "$p=[Environment]::GetCommandLineArgs()[-1];"+
    "Start-Process ('obsidian://team-core-pdf?vault='+[uri]::EscapeDataString($v)+'&pdf='+[uri]::EscapeDataString($p)); #";
  return `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "${script}" "%1"`;
}

export function pdfMenuArgs(action:"query"|"register"|"remove",vault:string):string[][] {
  if (action==="query") return menuKeys.map(key=>["query",key]);
  if (action==="remove") return menuKeys.map(key=>["delete",key,"/f"]);
  const add=(key:string,value:string)=>["add",key,"/ve","/t","REG_SZ","/d",value,"/f"];
  return menuKeys.flatMap(key=>[add(key+"\\command",pdfMenuCommand(vault)),add(key,`用 Team Core 临时阅读（${vault}）`)]);
}

interface Processes {
  execFile(file:string,args:string[],opts:{windowsHide:true},done:(error:(Error & {code?:number})|null)=>void):void;
}

export async function windowsPdfMenu(action:"query"|"register"|"remove",vault:string):Promise<boolean> {
  if (!Platform.isDesktopApp || !Platform.isWin) throw new Error("仅适用于 Windows 桌面端");
  const child=desktopModule<Processes>("child_process");
  for (const args of pdfMenuArgs(action,vault)) {
    const ok=await new Promise<boolean>((resolve,reject)=>{
      child.execFile("reg.exe",args,{windowsHide:true},error=>{
        if (!error) resolve(true);
        else if (action==="query" && error.code===1) resolve(false);
        else reject(new Error("无法访问当前用户的 Windows 右键菜单设置"));
      });
    });
    if (!ok) return false;
  }
  return action!=="remove";
}
