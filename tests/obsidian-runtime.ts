export { parse as parseYaml } from "yaml";

export function getFrontMatterInfo(text:string){
  const match=/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  return {exists:!!match,frontmatter:match?.[1]??'',contentStart:match?.[0].length??0};
}

export function setIcon(element: HTMLElement, icon: string): void { element.setAttribute("data-icon", icon); }

interface RequestUrlInput {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: ArrayBuffer;
}

export class TFile {}
export class FileSystemAdapter {}
export const Platform = { isDesktop: false, isMobile: false };
export class Modal {
  open(): void { /* Stub for the native folder picker. */ }
}
export class TFolder {
  path = "/";
  isRoot(): boolean { return this.path === "/"; }
}

export async function requestUrl(input: RequestUrlInput) {
  const response = await fetch(input.url, {
    method: input.method,
    headers: input.headers,
    body: input.body ? new Uint8Array(input.body) : undefined
  });
  const arrayBuffer = await response.arrayBuffer();
  const text = new TextDecoder().decode(arrayBuffer);
  const contentType = response.headers.get("content-type") ?? "";
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers.entries()),
    arrayBuffer,
    text,
    json: text && /application\/json/i.test(contentType) ? JSON.parse(text) : undefined
  };
}
