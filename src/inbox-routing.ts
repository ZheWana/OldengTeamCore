import type { App, TFile } from "obsidian";
import { boardInbox, setBoardInbox, type InboxRoute } from "./kanban-settings";
import { DEFAULT_INBOX_NOTE_PATH, isKanbanMarkdown, resolveInboxTargetPath } from "./inbox-pull";
import type { TeamCoreSettings } from "./types";
import { isPrivatePath } from "./vault";

export type InboxTarget = Pick<TeamCoreSettings, "inboxTargetNotePath" | "inboxTargetSection" | "inboxFeedbackSection" | "inboxTargetMode">;
export class InboxRouteError extends Error {}

/** The board itself identifies the destination even after a move or a fresh private pull. */
export async function syncInboxRoute(app: App, settings: InboxTarget, select = false) {
  const {vault,metadataCache} = app;
  const path = resolveInboxTargetPath(settings.inboxTargetNotePath);
  const routes: {file:TFile; route:InboxRoute; originalPath:string}[] = [];
  const chosen = vault.getFileByPath(path);
  const ordinary = chosen && !isKanbanMarkdown(await vault.cachedRead(chosen));
  if (select && (!chosen || ordinary)) return false;
  if (!settings.inboxTargetMode && ordinary && path !== DEFAULT_INBOX_NOTE_PATH) return false;
  if (!select && settings.inboxTargetMode === "note") {
    if (!chosen || ordinary) return false;
    throw new InboxRouteError(`收件箱笔记已移动或类型已变化，请重新选择：${path}`);
  }
  let target: TFile | undefined;
  for (const file of vault.getMarkdownFiles()) {
    if (!isPrivatePath(file.path)) continue;
    const cache = metadataCache.getFileCache(file);
    const fm = cache?.frontmatter;
    if (file.path !== path && cache && fm?.["kanban-plugin"] === undefined && fm?.["team-core-board"] === undefined) continue;
    const text = await vault.cachedRead(file);
    if (!isKanbanMarkdown(text)) continue;
    if (file.path === path) target = file;
    const route = boardInbox(text);
    if (route) routes.push({file,route,originalPath:file.path});
  }
  if (!select && routes.length > 1) throw new InboxRouteError(`多个看板标记为收件箱，已暂停投递。请在设置中重新选择：${routes.map(item=>item.file.path).sort().join("、")}`);
  if (!select && routes.length) {
    const {file,route} = routes[0];
    settings.inboxTargetNotePath = file.path;
    settings.inboxTargetSection = route.section;
    settings.inboxFeedbackSection = route.feedback;
    return true;
  }
  if (!select && (settings.inboxTargetMode === "board" || !chosen && path !== DEFAULT_INBOX_NOTE_PATH)) {
    throw new InboxRouteError(`未找到已选的收件箱看板，请重新选择：${path}`);
  }
  if (target) {
    const observed = routes.find(item=>item.file === target)?.route;
    const next = {section:settings.inboxTargetSection,feedback:settings.inboxFeedbackSection,updatedAt:Date.now()};
    await vault.process(target, text => {
      if (target.path !== path || !isPrivatePath(target.path) || JSON.stringify(boardInbox(text)) !== JSON.stringify(observed)) throw new InboxRouteError("收件箱目标已变化，请重新选择");
      return setBoardInbox(text, next);
    });
    if (JSON.stringify(boardInbox(await vault.read(target))) !== JSON.stringify(next)) throw new Error("看板收件箱写入校验失败");
  }
  if (select) for (const {file,route,originalPath} of routes) {
    if (file === target) continue;
    await vault.process(file, text => {
      if (file.path !== originalPath || !isPrivatePath(file.path) || JSON.stringify(boardInbox(text)) !== JSON.stringify(route)) throw new InboxRouteError("旧看板配置已变更，请重新选择");
      return setBoardInbox(text);
    });
    if (boardInbox(await vault.read(file))) throw new InboxRouteError(`旧标记清理失败，请重新选择：${originalPath}`);
  }
  return !!target;
}
