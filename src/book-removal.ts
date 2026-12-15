import { getFrontMatterInfo, parseYaml, type App, type TFile } from "obsidian";
import { parseBookCard, type BookCard } from "./book-index";
import { collectMarkdownReferences, collectPrivateAttachmentReferences, isAssetPath, isPrivatePath, PRIVATE_ASSETS_PREFIX } from "./vault";

// Do not rely on the filtered shelf or on backlinks alone: plain YAML paths need
// not appear in resolvedLinks, and newly written cards may still be indexing.
async function orphans(app:App,book:BookCard):Promise<Map<string,TFile>> {
  const {vault,metadataCache:cache}=app;
  const candidates=new Map<string,TFile>();
  for (const path of [book.ebook,book.cover]) {
    if (!path || !(isPrivatePath(book.path) ? path.startsWith(PRIVATE_ASSETS_PREFIX) : isAssetPath(path))) continue;
    const file=vault.getFileByPath(path);
    if (file && file.path===path) candidates.set(path,file);
  }
  if (!candidates.size) return candidates;
  const files=vault.getMarkdownFiles();
  const stamps=new Map(files.map(f=>[f.path,f.stat.mtime]));
  for (const file of files) {
    const content=await vault.cachedRead(file);
    const info=getFrontMatterInfo(content);
    const card=info.exists ? parseBookCard(file.path,parseYaml(info.frontmatter),(name,src)=>cache.getFirstLinkpathDest(name,src)?.path) : undefined;
    const refs=isPrivatePath(book.path) ? collectPrivateAttachmentReferences(content,file.path) : collectMarkdownReferences(content,file.path);
    for (const [path,asset] of candidates) {
      // Short wiki links may not have been indexed yet. Full paths, on the other
      // hand, distinguish same-named copies on the public and private shelves.
      const short=[asset.name,encodeURIComponent(asset.name)].some(name=>content.includes(`[[${name}]]`) || content.includes(`[[${name}|`) || content.includes(`](${name})`));
      if (card?.cover===path || card?.ebook===path || refs.includes(path) || short) candidates.delete(path);
    }
    if (!candidates.size) return candidates;
  }
  if (vault.getMarkdownFiles().some(f=>stamps.get(f.path)!==f.stat.mtime)) return new Map();
  for (const [source,links] of Object.entries(cache.resolvedLinks)) {
    if (source!==book.path) for (const path of candidates.keys()) if (links[path]) candidates.delete(path);
  }
  return candidates;
}

export async function removeBook(app:App,book:BookCard,cleanup:boolean,closeReaders:()=>Promise<void>):Promise<void> {
  const {vault,metadataCache:cache,fileManager}=app;
  const file=vault.getFileByPath(book.path);
  if (!file) throw new Error("书籍卡已移动或删除");
  await closeReaders();
  const stamp=file.stat.mtime;
  const info=getFrontMatterInfo(await vault.read(file));
  const current=info.exists && parseBookCard(book.path,parseYaml(info.frontmatter),(name,src)=>cache.getFirstLinkpathDest(name,src)?.path);
  if (!current || current.title!==book.title || current.ebook!==book.ebook || current.cover!==book.cover || stamp!==file.stat.mtime || file!==vault.getFileByPath(book.path)) throw new Error("书籍卡已变更，请重新确认");
  await fileManager.trashFile(file);
  if (!cleanup) return;
  try {
    for (const [path,asset] of await orphans(app,current)) {
      if (asset===vault.getFileByPath(path) && asset.path===path) await fileManager.trashFile(asset);
    }
  } catch { throw new Error("书籍卡已删除，部分附件无法确认或清理，已保留"); }
}
