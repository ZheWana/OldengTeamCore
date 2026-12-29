import { ButtonComponent, FuzzySuggestModal, MarkdownView, Modal, Notice, Platform, Plugin, TFile, TFolder, WorkspaceLeaf, addIcon, removeIcon, setIcon, setTooltip, type App, type FuzzyMatch } from "obsidian";
import { MINDMAP_ICON } from "./ui/shared";
import { desktopTools } from "./mobile-board";
import { MobileRestoredView } from "./ui/mobile-restored-view";
import { MINDMAP_SVG } from "./ui/mindmap-view";
import { DEFAULT_SETTINGS, type SyncSnapshot, type TeamCoreSettings } from "./types";
import { progressDetail } from "./sync-progress";
import { MobileSyncFeedback } from "./ui/mobile-sync-progress";
import { assertPrivateRootCanBeCreated, mergeSettings, PRIVATE_STATE_ERROR } from "./config";
import { DiagnosticsModal } from "./diagnostics-ui";
import { AttachmentManager } from "./ui/attachment-manager";
import { parseLogEntries, PluginLogger, type LogEntry } from "./logger";
import { SyncCoordinator, type RemoteDeletionDecision, type RemoteDeletionGroups } from "./sync";
import type { PublicWorktreeChange } from "./git";
import { COMMIT_HISTORY_VIEW_TYPE, DASHBOARD_VIEW_TYPE, KANBAN_VIEW_TYPE, LOCAL_CHANGES_VIEW_TYPE, MINDMAP_VIEW_TYPE, OUTLINE_MINDMAP_VIEW_TYPE, OutlineMindmapView, TeamCoreCommitHistoryView, TeamCoreDashboardView, TeamCoreKanbanView, TeamCoreLocalChangesView, TeamCoreMindmapView, TeamCoreSettingTab, TeamCoreToolsModal, type TeamCoreToolItem } from "./ui";
import { ConflictEditorModal } from "./conflict-ui";
import { requestConfirmation, requestDeletionConfirmation, type DeletionRestoreItem } from "./confirm";
import { createVaultAdapter, isHiddenAssetsFolderPath, isPrivatePath } from "./vault";
import { GitRepository } from "./git";
import { createEmptyFileAuthorRegistry, currentAuthorName, FileAuthorService, newNoteText } from "./file-authors";
import { AuthorDisplayService } from "./author-display";
import { AGENTS_GUIDE_PATH, FILE_AUTHORS_PATH, MANIFEST_PATH, PRIVATE_FOLDER, UNCLAIMED_AUTHOR } from "./constants";
import type { SerializedPluginData } from "./persistence";
import { openLocalState } from "./local-state";
import { QuickAuthorModal } from "./quick-author-modal";
import { LocalAiBridgeServer, type AiBridgeRuntimeInfo } from "./ai-bridge";
import { conflict } from "./ai-events";
import { InlineAi, inlineAiField } from "./ui/inline-ai";
import { renderInteractiveBlock } from "./ui/interactive-widget";
import type { Editor } from "obsidian";
import { AGENTS_MD_PATH, CLAUDE_MD_PATH, PROJECT_MCP_CONFIG_PATH, copyExternalAiPrompt, syncAiWorkspaceFiles } from "./ai-workspace";
import { encodeClipperPairingCode, generateClipperToken } from "./clipper-bridge";
import { InboxReceipts, pullRemoteInboxToPrivateNote } from "./inbox-pull";
import { InboxRouteError, syncInboxRoute, type InboxTarget } from "./inbox-routing";
import { createDefaultKanbanMarkdown, isKanbanBoardFrontmatter } from "./kanban-parser";
import { boardOpenMode, setBoardOpenMode, type OpenMode } from "./kanban-settings";
import { trackMobileKeyboard } from "./ui/mobile-keyboard";
import { tryExpandWikiLinkToFolderOnTab, WikiLinkCreateSuggest } from "./wikilink-create-suggest";
import { BookLibrary } from "./book-library";
import { annotationPreview } from "./ui/annotation-preview";
import { ReadingState } from "./reading-state";
import { ReadingStore } from "./reading-store";
import { BookCardBanners } from "./ui/book-card-banner";
import { ledgerLanguage } from "./reading-markdown";
import { renderReadingLedger } from "./ui/reading-ledger";
import { blurAndroidEditor, BookReaderView, READER_VIEW_TYPE, openBookReader, setLazyHydratingReaderLeaf } from "./ui/book-reader-view";
import { BOOKSHELF_VIEW_TYPE, BookNoteModal, BookshelfView } from "./ui/bookshelf-view";
import { EXTERNAL_PDF_LABEL, EXTERNAL_PDF_VIEW, ExternalPdfView, openLocalPdf, openPdfStart, READER_FORMATS } from "./ui/external-pdf-view";
import { isReaderBook } from "./standalone-pdf";
import { applyParagraphSpacing } from "./editor-spacing";
import { normalizeAppliedSharedPlugins, type AppliedSharedPluginsMap } from "./shared-plugins-v2";
import { checkRemoteVersionPolicy, setClientVersion, VersionGateError, type VersionPolicy } from "./version-policy";

function createInstallationId(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export default class TeamCorePlugin extends Plugin {
  teamCoreSettings: TeamCoreSettings = { ...DEFAULT_SETTINGS };
  coordinator!: SyncCoordinator;
  private statusBar!: HTMLElement;
  private statusText!: HTMLElement;
  private statusProgress!: HTMLProgressElement;
  private latestSnapshot: SyncSnapshot = { state: "uninitialized", pendingFiles: [] };
  private readonly snapshotListeners = new Set<(snapshot: SyncSnapshot) => void>();
  private logger!: PluginLogger;
  private conflictEditor: ConflictEditorModal | undefined;
  private readonly mobileSession = Platform.isMobile ? new MobileSyncFeedback(this.app) : undefined;
  private openingConflictEditor = false;
  private authorService!: FileAuthorService;
  private persistentData!: SerializedPluginData;
  private files!: Awaited<ReturnType<typeof openLocalState>>;
  private restartRequiredModalOpen = false;
  private aiBridge!: LocalAiBridgeServer;
  private inlineAi?: InlineAi;
  private inboxReceipts!: InboxReceipts;
  private books!: BookLibrary;
  private pullingQqInbox = false;
  private lastQqInboxPullAt = 0;
  private readonly noteWindows = new Set<Window>();
  private restoringGhostTabs = false;
  private versionUpgradeModalOpen = false;
  private notifiedUpdateVersion = "";
  private sharedPluginsApplied: AppliedSharedPluginsMap = {};

  private trackNoteWindow(win: Window): void {
    this.noteWindows.add(win);
    applyParagraphSpacing(win.document.body, this.teamCoreSettings.editorParagraphSpacing);
  }

  async onload(): Promise<void> {
    const onloadStart=performance.now();
    setClientVersion(this.manifest.version);
    this.registerMarkdownCodeBlockProcessor("interactive-html", renderInteractiveBlock);
    if (Platform.isMobile) trackMobileKeyboard(this,window);
    const loadDataStart=performance.now();
    const loadedData:unknown=await this.loadData() as unknown;
    const loadDataMs=performance.now()-loadDataStart;
    const localStateStart=performance.now();
    this.files = await openLocalState(this.app.vault.adapter, this.app.vault.configDir, loadedData, data => this.saveData(data));
    const openLocalStateMs=performance.now()-localStateStart;
    const { config: storedData, local, privateSyncState, state } = this.files;
    this.persistentData = this.files.settings;
    if (local.inboxBoard !== undefined) {
      const archive = local.archivedInboxBoard;
      if (archive === undefined) await state.update({archivedInboxBoard:local.inboxBoard});
      if (archive === undefined || JSON.stringify(archive) === JSON.stringify(local.inboxBoard)) await state.remove(["inboxBoard"]);
      const keys = "archivedInboxBoard / inboxBoard";
      new Notice(`旧收件箱卡片已保留在插件目录 local-state.json（${keys}），请核对未入笔记的卡片。`, 15000);
    }
    this.sharedPluginsApplied = normalizeAppliedSharedPlugins(local.sharedPluginsApplied);
    this.inboxReceipts = new InboxReceipts(local.inboxReceipts, inboxReceipts => state.update({ inboxReceipts }));
    this.teamCoreSettings = mergeSettings({ ...storedData, privateSyncState });
    if (this.teamCoreSettings.privateSyncState.unavailable) new Notice(PRIVATE_STATE_ERROR, 15_000);
    this.trackNoteWindow(window);
    this.app.workspace.iterateAllLeaves(leaf => this.trackNoteWindow(leaf.view.containerEl.win));
    this.registerEvent(this.app.workspace.on("window-open", (_, win) => this.trackNoteWindow(win)));
    this.registerEvent(this.app.workspace.on("window-close", (_, win) => { this.noteWindows.delete(win); }));
    const reading = new ReadingState({ ...local, readingPreferences: storedData.readingPreferences }, state, this.persistentData);
    const records = reading.markdown = new ReadingStore(this.app,reading,()=>this.ensurePrivateFolder());
    this.registerEvent(this.app.metadataCache.on("changed",(file,text)=>records.index(file,true,text)));
    this.registerEvent(records.watchResolution());
    this.registerEvent(this.app.metadataCache.on("deleted",file=>records.remove(file.path)));
    this.registerEvent(this.app.vault.on("rename",(file,oldPath)=>{
      records.remove(oldPath);
      if (file instanceof TFile) records.index(file);
    }));
    const reindexStart=performance.now();
    records.reindex(false);
    const reindexMs=performance.now()-reindexStart;
    // Attachment retirement is shared through .team/assets-manifest.json.
    // Discard the former local-only queue rather than letting a device-specific
    // timestamp continue to influence shared object cleanup.
    if ("assetRetention" in storedData) {
      await this.persistentData.remove(["assetRetention"]);
    }
    if (!this.teamCoreSettings.installationId) {
      this.teamCoreSettings.installationId = createInstallationId();
      await this.persistentData.update({ installationId: this.teamCoreSettings.installationId });
    }
    this.logger = new PluginLogger(() => false, parseLogEntries(this.files.diagnosticLogs), (entries) => this.persistDiagnosticLogs(entries));
    this.registerDomEvent(window, "error", (event) => {
      this.logger.error("未捕获运行时错误", { message: event.message, source: event.filename, line: event.lineno, column: event.colno });
    });
    this.registerDomEvent(window, "unhandledrejection", (event) => {
      this.logger.error("未处理的 Promise 异常", { reason: event.reason instanceof Error ? event.reason : String(event.reason) });
    });
    this.statusBar = this.addStatusBarItem();
    this.statusBar.addClass("team-core-status");
    this.statusBar.addEventListener("click", () => void this.handleSyncAction());
    this.statusText = this.statusBar.createSpan("team-core-status-text");
    this.statusProgress = this.statusBar.createEl("progress", { cls: "team-core-status-progress" });
    this.statusProgress.hidden = true;
    this.coordinator = new SyncCoordinator(this.app, () => this.teamCoreSettings, {
      reading,
      onSnapshot: (snapshot) => this.updateSnapshot(snapshot),
      onNotice: (message) => new Notice(message),
      onRestartRequired: () => this.openRestartRequiredModal(),
      onVersionUpgradeRequired: (policy, message) => this.openVersionUpgradeModal(policy, true, message),
      getSharedPluginsApplied: () => this.sharedPluginsApplied,
      onSharedPluginsApplied: async (applied) => {
        await state.update({ sharedPluginsApplied: applied });
        this.sharedPluginsApplied = applied;
      },
      onPrivateSettings: fields => this.persistentData.update(fields),
      onPrivateSyncState: async (state) => {
        await this.files.privateState.update({ value: state });
      },
      onPendingDeletionPaths: async (paths) => {
        this.teamCoreSettings.pendingDeletionPaths = paths;
        await this.saveSettings();
      },
      onPendingDeletionFolders: async (folders) => {
        this.teamCoreSettings.pendingDeletionFolders = folders;
        await this.saveSettings();
      },
      onPendingPublicMoves: async (moves) => {
        this.teamCoreSettings.pendingPublicMoves = moves;
        await this.saveSettings();
      },
      onPublicSyncTransaction: transaction => this.persistentData.update({ publicSyncTransaction: transaction }),
      confirmRemoteDeletions: (paths) => this.confirmRemoteDeletions(paths),
      confirmPublicConfigurationChanges: (changes) => this.confirmPublicConfigurationChanges(changes)
    }, this.logger);
    this.authorService = this.createFileAuthorService();
    this.aiBridge = new LocalAiBridgeServer({
      sequence: typeof local.aiBridgeSeq === "number" ? local.aiBridgeSeq : 0,
      saveSequence: aiBridgeSeq => state.update({ aiBridgeSeq }),
      app: this.app,
      getSettings: () => this.teamCoreSettings,
      getSnapshot: () => this.latestSnapshot,
      getAuthorService: () => this.authorService,
      getAuthorDisplay: () => this.authorDisplayService(),
      getLocalChangeSnapshot: () => this.coordinator.getLocalChangeSnapshot(),
      triggerSync: target => this.coordinator.runBridgeSync(target),
      publishDraft: (file,target,authors) => this.coordinator.publishFromBridge(file,target,authors),
      history: () => new GitRepository(createVaultAdapter(this.app.vault.adapter), this.teamCoreSettings, this.logger, this.app.vault.configDir),
      discard: item => this.coordinator.discardLocalChange(item),
      checkEditor: (path, body) => {
        for (const { view } of this.app.workspace.getLeavesOfType("markdown")) {
          if (view instanceof MarkdownView && view.file?.path === path && view.getMode() === "source" && view.editor.getValue() !== body.replace(/\r\n/g, "\n")) conflict("编辑器有未保存的修改，请稍后重试");
        }
      },
      reply: (event, reply) => {
        if (!this.inlineAi) throw new Error("请在桌面端使用行内协作");
        return event.type === "book_prompt" ? this.inlineAi.replyBook(event, reply) : this.inlineAi.reply(event, reply);
      },
      preview: (...args) => this.inlineAi?.preview(...args) ?? Promise.resolve(false),
      refreshAuthorDisplays: () => this.refreshAuthorDisplays(),
      onAttachmentImported: path => this.coordinator.markAttachmentImported(path),
      refreshInboxRoute: () => this.refreshInboxRoute(),
      logger: this.logger
    });
    const desktop = desktopTools(Platform);
    if (desktop) {
      this.registerEditorExtension(inlineAiField);
      this.inlineAi = new InlineAi(this.app, this.aiBridge, () => this.teamCoreSettings);
      this.registerEvent(this.app.workspace.on("layout-change", () => this.inlineAi?.checkViews()));
      this.registerEvent(this.app.workspace.on("file-open", () => this.inlineAi?.checkViews()));
      this.addCommand({ id: "send-to-ai", name: "发送给 AI", editorCallback: (editor, view) => this.sendToAi(editor, view.file) });
      const copyLabel = "复制外部 AI 协作启动词";
      const canCopy = () => this.teamCoreSettings.aiBridgeEnabled && this.getAiBridgeRuntimeInfo().running;
      const copyPrompt = () => {
        if (canCopy()) void copyExternalAiPrompt(this.app.vault.getName(), navigator.clipboard, message => new Notice(message));
      };
      this.addCommand({
        id: "copy-external-ai-prompt", name: copyLabel,
        checkCallback: checking => {
          if (!canCopy()) return false;
          if (!checking) copyPrompt();
          return true;
        }
      });
      this.registerEvent(this.app.workspace.on("editor-menu", (menu, editor, view) => {
        menu.addItem(item => item.setTitle("发送给 AI").setIcon("send").onClick(() => this.sendToAi(editor, view.file)));
        if (canCopy()) menu.addItem(item => item.setTitle(copyLabel).setIcon("copy").onClick(copyPrompt));
      }));
      this.addCommand({ id: "clear-ai-queue", name: "清空 AI 队列", callback: () => {
        this.aiBridge.events.clear();
        this.inlineAi?.closeReaders();
        this.inlineAi?.reconcile(true, true, true);
        new Notice("已清空 AI 队列");
      } });
    }
    this.addSettingTab(new TeamCoreSettingTab(this.app, this));
    this.registerView(DASHBOARD_VIEW_TYPE, (leaf) => new TeamCoreDashboardView(
      leaf,
      () => this.teamCoreSettings,
      () => this.authorService,
      () => this.authorDisplayService(),
      () => this.coordinator.markManagedPathChanged(MANIFEST_PATH)
    ));
    this.registerView(COMMIT_HISTORY_VIEW_TYPE, (leaf) => new TeamCoreCommitHistoryView(
      leaf,
      () => this.teamCoreSettings,
      () => this.authorDisplayService()
    ));
    this.registerView(LOCAL_CHANGES_VIEW_TYPE, (leaf) => new TeamCoreLocalChangesView(
      leaf,
      () => this.coordinator.getLocalChangeSnapshot(),
      (item) => this.coordinator.discardLocalChange(item),
      (path) => this.readHeadText(path),
      listener => {
        this.snapshotListeners.add(listener);
        listener(this.latestSnapshot);
        return () => this.snapshotListeners.delete(listener);
      }
    ));
    if (desktop) {
      addIcon(MINDMAP_ICON, MINDMAP_SVG);
      this.register(() => removeIcon(MINDMAP_ICON));
      this.registerView(MINDMAP_VIEW_TYPE, (leaf) => new TeamCoreMindmapView(leaf));
    } else {
      for (const type of [MINDMAP_VIEW_TYPE, OUTLINE_MINDMAP_VIEW_TYPE]) {
        this.registerView(type, leaf => new MobileRestoredView(leaf, type));
      }
    }
    this.books = new BookLibrary(this.app, () => this.teamCoreSettings.gitUsername, (...args) => this.coordinator.ensurePublicAsset(...args),()=>this.coordinator.awaitStaging(),reading,
      path => new AttachmentManager(this.app, this.coordinator, path).open(), () => currentAuthorName(this.teamCoreSettings));
    const recent=this.books.recent;
    this.register(()=>recent.shutdown());
    this.registerEvent(this.app.vault.on("delete",file=>recent.invalidate(file.path)));
    this.registerEvent(this.app.vault.on("modify",file=>recent.invalidate(file.path)));
    this.registerEvent(this.app.vault.on("rename",(file,old)=>{recent.invalidate(old);recent.invalidate(file.path);}));
    this.registerView(BOOKSHELF_VIEW_TYPE, (leaf) => new BookshelfView(leaf, this.books));
    this.addChild(new BookCardBanners(this.app, this.books, reading, this.inlineAi));
    annotationPreview(this,this.books.annotations);
    this.registerView(READER_VIEW_TYPE, (leaf) => new BookReaderView(leaf, this.books, reading, this.logger, this.inlineAi, () => this.teamCoreSettings));
    this.registerMarkdownCodeBlockProcessor(ledgerLanguage, (source, el) => renderReadingLedger(this.app, this.books, source, el));
    if (Platform.isDesktopApp) {
      this.registerView(EXTERNAL_PDF_VIEW,leaf=>new ExternalPdfView(leaf,reading));
      this.addCommand({id:"open-external-pdf",name:EXTERNAL_PDF_LABEL,callback:()=>void openPdfStart(this.app)});
      this.registerObsidianProtocolHandler("team-core-pdf",data=>openLocalPdf(this.app,data.pdf ?? data.file ?? data.path));
    }
    this.registerView(KANBAN_VIEW_TYPE, (leaf) => new TeamCoreKanbanView(leaf, {
      noteText: (path,text) => newNoteText(path,text,currentAuthorName(this.teamCoreSettings)),
      reading,
      onOpenAsMarkdown: async (targetLeaf) => this.openKanbanLeafAsMarkdown(targetLeaf),
      onPullInbox: async () => this.pullQqInbox(true)
    }));
    if (desktop) this.registerView(OUTLINE_MINDMAP_VIEW_TYPE, (leaf) => new OutlineMindmapView(leaf, {
      savePastedImages: (images, sourceFile) => this.coordinator.savePastedImages(images, sourceFile),
      onSwitchToMarkdown: (targetLeaf, file) => this.openOutlineLeafAsMarkdown(targetLeaf, file)
    }));
    const createSuggest = new WikiLinkCreateSuggest(this.app, () => currentAuthorName(this.teamCoreSettings));
    this.registerEditorSuggest(createSuggest);
    // Prioritize ahead of Obsidian's built-in [[ suggestor ONLY when no existing note matches
    // (onTrigger returns null whenever any existing note matches, keeping native suggest untouched).
    const suggestMgr = (this.app.workspace as unknown as { editorSuggest?: { suggests?: unknown[] } }).editorSuggest;
    if (Array.isArray(suggestMgr?.suggests)) {
      const idx = suggestMgr.suggests.indexOf(createSuggest);
      if (idx > 0) {
        suggestMgr.suggests.splice(idx, 1);
        suggestMgr.suggests.unshift(createSuggest);
      }
    }
    this.registerDomEvent(document, "keydown", (event: KeyboardEvent) => {
      if (event.key !== "Tab" || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey || event.isComposing) return;
      const suggestEl = document.querySelector<HTMLElement>(".suggestion-container");
      if (suggestEl && suggestEl.offsetParent !== null && suggestEl.getBoundingClientRect().height > 0) return;
      const editor = this.app.workspace.activeEditor?.editor;
      if (!editor) return;
      if (tryExpandWikiLinkToFolderOnTab(this.app, editor)) {
        event.preventDefault();
        event.stopPropagation();
      }
    }, true);
    if (desktop) this.addRibbonIcon(MINDMAP_ICON, "打开知识库导图", () => void this.openMindmap());
    this.addRibbonIcon("kanban", "打开看板", () => void this.openKanban());
    this.addRibbonIcon("library", "打开书架", () => void this.openBookshelf());
    this.addCommand({ id: "open-bookshelf", name: "打开书架", callback: () => void this.openBookshelf() });
    const readerLabel = "用 Team Core 阅读器打开";
    const readable = (file:TFile) => isReaderBook(file.path,this.app.vault.configDir);
    const openReader = (file: TFile) => {
      const book = this.books.findBookCard(file.path) ?? { path: "", title: file.name, ebook: file.path };
      void openBookReader(this.app, book).catch(() => new Notice("无法打开电子书"));
    };
    this.addCommand({ id: "open-pdf-reader", name: readerLabel, callback: () => {
      const active = this.app.workspace.getActiveFile();
      if (active && readable(active)) return openReader(active);
      class BookPicker extends FuzzySuggestModal<TFile> {
        getItems(): TFile[] { return this.app.vault.getFiles().filter(readable); }
        getItemText(file: TFile): string { return file.path; }
        onChooseItem(file: TFile): void { openReader(file); }
      }
      const picker = new BookPicker(this.app);
      picker.setPlaceholder(`选择要阅读的 ${READER_FORMATS}`);
      picker.open();
    } });
    this.addCommand({ id: "jump-to-book-annotation", name: "跳转到批注原文", editorCallback: (editor, ctx) => {
      if (!ctx.file) return;
      try {
        const { book, note } = this.books.annotations.atCursor(ctx.file, editor.getValue(), editor.posToOffset(editor.getCursor()));
        void openBookReader(this.app, book, note).catch(() => new Notice("无法打开批注原文"));
      } catch (error) { new Notice(error instanceof Error ? error.message : "无法定位批注"); }
    } });
    this.addCommand({ id: "new-book-card", name: "新建书籍卡", callback: () => new BookNoteModal(this.app, this.books).open() });
    this.addCommand({ id: "sync-now", name: "立即同步", callback: () => void this.handleSyncAction() });
    this.addCommand({ id: "attachment-manager", name: "附件传输与本地缓存", callback: () => new AttachmentManager(this.app, this.coordinator).open() });
    this.addCommand({ id: "clone-remote", name: "从远端知识库导入", callback: () => void this.confirmClone() });
    this.addCommand({ id: "pull-qq-inbox", name: "拉取灵感收件箱", callback: () => void this.pullQqInbox(true) });
    this.addCommand({ id: "open-kanban", name: "打开看板", callback: () => void this.openKanban() });
    if (desktop) {
      this.addCommand({ id: "toggle-outline-mindmap", name: "切换大纲导图撰文视图", callback: () => void this.toggleOutlineMindmapView() });
      this.addCommand({ id: "open-mindmap", name: "打开知识库导图", icon: MINDMAP_ICON, callback: () => void this.openMindmap() });
    }
    this.addCommand({ id: "open-dashboard", name: "打开团队看板", callback: () => void this.openDashboard() });
    this.addCommand({ id: "open-local-changes", name: "打开本地修改", callback: () => void this.openLocalChanges() });
    this.addCommand({ id: "open-commit-history", name: "打开提交历史", callback: () => void this.openCommitHistory() });
    this.addCommand({ id: "open-tools-menu", name: "更多工具与高级操作…", callback: () => this.openToolsMenu() });
    this.registerEvent(this.app.workspace.on("file-open", (file) => {
      if (file instanceof TFile) {
        void this.maybeOpenFileAsKanban(file);
        window.requestAnimationFrame(() => void this.maybeOpenFileAsKanban(file));
      }
      this.refreshKanbanHeaderButtons();
    }));
    this.registerEvent(this.app.workspace.on("active-leaf-change", (leaf) => {
      if (leaf?.view instanceof MarkdownView && leaf.view.file) {
        void this.maybeOpenFileAsKanban(leaf.view.file, leaf);
      }
      this.refreshKanbanHeaderButtons();
    }));
    this.registerEvent(this.app.workspace.on("layout-change", () => {
      this.refreshKanbanHeaderButtons();
    }));
    this.registerEvent(this.app.metadataCache.on("changed", () => {
      this.refreshKanbanHeaderButtons();
    }));
    this.app.workspace.onLayoutReady(() => {
      this.refreshKanbanHeaderButtons();
    });
    this.registerEvent(this.app.workspace.on("file-menu", (menu, file) => {
      if (file instanceof TFile && readable(file)) {
        menu.addItem(item => item.setTitle(readerLabel).setIcon("book-open").onClick(() => openReader(file)));
        return;
      }
      if (!(file instanceof TFile) || file.extension !== "md") return;
      const isBoard = this.isKanbanFileByCache(file);
      menu.addItem((item) => item
        .setTitle(isBoard ? "用看板视图打开" : "转为看板视图打开")
        .setIcon("kanban")
        .onClick(() => void this.openFileInKanban(file)));
      if (desktop) menu.addItem((item) => item
        .setTitle("以大纲导图撰文打开")
        .setIcon("network")
        .onClick(() => void this.openFileInOutlineMindmap(file)));
    }));
    this.registerEvent(this.app.vault.on("modify", (file) => {
      if (!(file instanceof TFile)) return;
      if (file.path === FILE_AUTHORS_PATH) this.invalidateFileAuthors();
      else if (file.extension === "md") {
        this.authorService.invalidatePath(file.path);
        void this.refreshNoteAuthors(file);
      }
      this.coordinator.markFileChanged(file,records.isWriting(file.path));
    }));
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
      if (file instanceof TFile) {
        this.coordinator.markFileRenamed(file, oldPath);
        void this.authorService.migrateMovedPath(oldPath, file.path).finally(() => {
          this.authorService.invalidate();
          void this.refreshNoteAuthors();
        });
      } else if (file instanceof TFolder) {
        this.coordinator.markFolderRenamed(file, oldPath);
        this.authorService.invalidate();
        void this.refreshNoteAuthors();
      }
    }));
    this.registerEvent(this.app.vault.on("delete", (file) => {
      if (file instanceof TFile) {
        if (file.path === FILE_AUTHORS_PATH) this.invalidateFileAuthors();
        this.coordinator.markFileDeleted(file);
      }
      else if (file instanceof TFolder) this.coordinator.markFolderDeleted(file);
    }));
    this.registerEvent(this.app.workspace.on("editor-change", (_editor, info) => {
      if (info.file) this.coordinator.markPrivateMoveEdited(info.file);
    }));
    this.registerEvent(this.app.workspace.on("editor-paste", (event, editor, info) => {
      if (event.defaultPrevented) return;
      if (this.coordinator.handleEditorPaste(event, editor, info.file)) event.preventDefault();
    }));
    this.registerEvent(this.app.workspace.on("file-open", (file) => {
      void this.refreshNoteAuthors();
      if (file instanceof TFile && this.teamCoreSettings.lazyAttachments) {
        void this.coordinator.ensureAttachmentsForFile(file);
      }
    }));
    this.registerEvent(this.app.workspace.on("layout-change", () => {
      void this.refreshNoteAuthors();
      void this.restoreGhostTabs();
    }));
    this.app.workspace.onLayoutReady(() => {
      void this.restoreGhostTabs();
      this.registerEvent(this.app.vault.on("create", (file) => {
        if (file instanceof TFile) this.coordinator.markFileCreated(file,records.isWriting(file.path));
      }));
      void this.coordinator.prepareLocalVault()
        .then(() => this.coordinator.recoverPublicSyncTransaction())
        .then(() => this.coordinator.refreshState())
        .catch((error) => new Notice(`同步启动检查未完成：${error instanceof Error ? error.message : String(error)}`))
        .finally(() => this.coordinator.start());
      void this.refreshNoteAuthors();
      void this.syncAiBridgeState();
      void this.refreshInboxRoute().then(() => this.pullQqInbox(false)).catch((error: unknown) => new Notice(String(error)));
      void this.checkVersionPolicy();
    });
    this.registerInterval(window.setInterval(() => {
      if (document.visibilityState !== "hidden") void this.pullQqInbox(false);
    }, 5 * 60_000));
    this.registerDomEvent(window, "focus", () => void this.pullQqInbox(false));
    this.register(() => this.removeNoteAuthorDecorations());
    this.hideAssetsInFileExplorer();
    this.updateSnapshot(this.latestSnapshot);
    const totalMs=performance.now()-onloadStart;
    this.logger.debug("Plugin onload timings",{loadDataMs:Math.round(loadDataMs),openLocalStateMs:Math.round(openLocalStateMs),reindexMs:Math.round(reindexMs),setupMs:Math.round(totalMs-loadDataMs-openLocalStateMs-reindexMs),totalMs:Math.round(totalMs)});
  }

  onunload(): void {
    for (const win of this.noteWindows) applyParagraphSpacing(win.document.body, "default");
    this.noteWindows.clear();
    this.logger?.flush();
    this.conflictEditor?.close();
    this.conflictEditor = undefined;
    this.mobileSession?.dispose();
    this.coordinator?.stop();
    this.inlineAi?.destroy();
    void this.aiBridge?.stop();
    document.querySelectorAll(".team-core-switch-kanban-action").forEach((el) => el.remove());
  }

  private routedToBoard = false;
  private routing = Promise.resolve();

  refreshInboxRoute(select = false, change:Partial<InboxTarget> = {}): Promise<void> {
    const next = this.routing.then(() => this.persistInboxRoute(select,change));
    this.routing = next.catch(() => undefined);
    return next;
  }

  private async persistInboxRoute(select: boolean, change:Partial<InboxTarget>): Promise<void> {
    const {inboxTargetNotePath,inboxTargetSection,inboxFeedbackSection,inboxTargetMode} = this.teamCoreSettings;
    const target: InboxTarget = {inboxTargetNotePath,inboxTargetSection,inboxFeedbackSection,inboxTargetMode,...change};
    const board = await syncInboxRoute(this.app,target,select);
    if (board) {
      target.inboxTargetMode = "board";
      if (!this.routedToBoard || inboxTargetNotePath !== target.inboxTargetNotePath) {
        await this.persistentData.update({...target,inboxTargetSection:undefined,inboxFeedbackSection:undefined});
      }
    } else if (select) {
      target.inboxTargetMode = "note";
      await this.persistentData.update(target);
    }
    this.routedToBoard = board;
    Object.assign(this.teamCoreSettings,target);
  }

  async saveSettings(): Promise<void> {
    for (const win of this.noteWindows) applyParagraphSpacing(win.document.body, this.teamCoreSettings.editorParagraphSpacing);
    // Private settings are committed by the coordinator under the sync lock.
    // A queued save of unrelated public settings must not restore an old target.
    const settings = Object.fromEntries(Object.entries(this.teamCoreSettings).filter(([key]) => !key.startsWith("private") && !key.startsWith("publicSyncTransaction")));
    if (this.routedToBoard) { delete settings.inboxTargetSection; delete settings.inboxFeedbackSection; }
    await this.persistentData.update(settings);
    this.authorService = this.createFileAuthorService();
    void this.refreshNoteAuthors();
    this.coordinator?.start();
    await this.syncAiBridgeState();
  }

  private async restoreGhostTabs(): Promise<void> {
    if (this.restoringGhostTabs) return;
    this.restoringGhostTabs = true;
    try {
      const teamViewTypes = new Set([
        READER_VIEW_TYPE,
        BOOKSHELF_VIEW_TYPE,
        KANBAN_VIEW_TYPE,
        OUTLINE_MINDMAP_VIEW_TYPE,
        MINDMAP_VIEW_TYPE,
        DASHBOARD_VIEW_TYPE,
        COMMIT_HISTORY_VIEW_TYPE,
        LOCAL_CHANGES_VIEW_TYPE,
        EXTERNAL_PDF_VIEW
      ]);
      const targets: WorkspaceLeaf[] = [];
      this.app.workspace.iterateAllLeaves((leaf) => {
        if (!leaf.isDeferred) return;
        const viewType = leaf.getViewState().type;
        if (typeof viewType !== "string" || !teamViewTypes.has(viewType)) return;
        const icon = typeof leaf.view?.getIcon === "function" ? leaf.view.getIcon() : "";
        if (leaf.getDisplayText() === viewType || icon === "lucide-ghost" || icon === "ghost") {
          targets.push(leaf);
        }
      });
      if (!targets.length) return;
      for (const leaf of targets) {
        setLazyHydratingReaderLeaf(leaf, true);
        try {
          await leaf.loadIfDeferred().catch(() => undefined);
        } finally {
          setLazyHydratingReaderLeaf(leaf, false);
        }
      }
      if (targets.some(leaf => !leaf.isDeferred)) this.app.workspace.requestSaveLayout();
    } finally {
      this.restoringGhostTabs = false;
    }
  }

  private sendToAi(editor: Editor, file: TFile | null): void {
    if (!file || file.extension !== "md") return;
    const path = file.path;
    if (!this.aiBridge.getRuntimeInfo().running) { new Notice("请先在设置中启用本地 AI 服务"); return; }
    if (isPrivatePath(path) && !this.teamCoreSettings.aiBridgeAllowPrivateNotes) { new Notice("未授权 AI 访问私人笔记"); return; }
    this.inlineAi?.compose(editor, file);
  }

  getAiBridgeRuntimeInfo(): AiBridgeRuntimeInfo {
    return this.aiBridge?.getRuntimeInfo() ?? { running: false };
  }

  async syncAiBridgeState(): Promise<void> {
    if (!this.aiBridge) return;
    const settings = this.teamCoreSettings;
    this.inlineAi?.reconcile(settings.aiBridgeEnabled, settings.aiBridgeAllowWrite, settings.aiBridgeAllowPrivateNotes);
    if (desktopTools(Platform) && this.teamCoreSettings.aiBridgeEnabled) {
      try {
        await this.aiBridge.start();
      } catch (error) {
        this.logger.error("启动本地 AI MCP 服务失败", { error: error instanceof Error ? error.message : String(error) });
        new Notice(`启动本地 AI MCP 服务失败：${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    await this.aiBridge.stop();
  }

  async generateAiWorkspaceConfig(): Promise<string[]> {
    const written = await syncAiWorkspaceFiles(this.app, this.teamCoreSettings, { includeClaudePointer: true });
    for (const path of [AGENTS_MD_PATH, PROJECT_MCP_CONFIG_PATH, CLAUDE_MD_PATH]) {
      if (written.includes(path)) this.coordinator.markManagedPathChanged(path);
    }
    new Notice(`已生成目录级 AI 配置：${written.join("、")}`);
    return written;
  }

  async copyClipperPairingCode(): Promise<void> {
    if (!Platform.isDesktop) {
      new Notice("浏览器剪藏配对仅支持桌面端");
      return;
    }
    if (!this.teamCoreSettings.aiBridgeEnabled) {
      this.teamCoreSettings.aiBridgeEnabled = true;
    }
    if (!this.teamCoreSettings.clipperToken) {
      this.teamCoreSettings.clipperToken = generateClipperToken();
    }
    await this.saveSettings();
    const info = this.getAiBridgeRuntimeInfo();
    if (!info.running || !info.port) {
      new Notice("本地接口服务未启动，请确认已开启本地桥接服务");
      return;
    }
    const code = encodeClipperPairingCode(info.port, this.teamCoreSettings.clipperToken, this.app.vault.getName());
    await navigator.clipboard.writeText(code);
    new Notice("已复制浏览器剪藏配对码，粘贴到扩展弹窗即可连接");
  }

  private async confirmRemoteDeletions(groups: RemoteDeletionGroups): Promise<RemoteDeletionDecision> {
    if (groups.moves.length && !await this.confirmPublicMoves(groups.moves)) return { confirmed: false, restorePaths: [] };
    const restorePaths: string[] = [];
    if (groups.knowledgePaths.length) {
      const result = await this.confirmKnowledgeDeletion(groups.knowledgePaths, groups.folders);
      if (!result.confirmed) return { confirmed: false, restorePaths: [] };
      restorePaths.push(...result.restorePaths);
    }
    if (groups.configurationPaths.length) {
      const result = await this.confirmConfigurationDeletion(groups.configurationPaths, groups.folders);
      if (!result.confirmed) return { confirmed: false, restorePaths: [] };
      restorePaths.push(...result.restorePaths);
    }
    return { confirmed: true, restorePaths: [...new Set(restorePaths)].sort() };
  }

  private deletionRestoreItems(paths: readonly string[], folders: readonly string[]): DeletionRestoreItem[] {
    const normalizedPaths = [...new Set(paths)].sort();
    const folderItems = [...new Set(folders)].sort()
      .map((folder) => ({ folder, paths: normalizedPaths.filter((path) => path === folder || path.startsWith(`${folder}/`)) }))
      .filter((item) => item.paths.length > 0)
      .map((item) => ({ label: `${item.folder}/`, paths: item.paths, kind: "folder" as const }));
    return [
      ...folderItems,
      ...normalizedPaths.map((path) => ({ label: path, paths: [path], kind: "file" as const }))
    ];
  }

  private async confirmKnowledgeDeletion(paths: readonly string[], folders: readonly string[]) {
    return requestDeletionConfirmation(this.app, {
      title: "确认同步删除知识库内容",
      message: `以下 ${paths.length} 项笔记、附件或知识库内容删除会同步到所有成员：`,
      items: this.deletionRestoreItems(paths, folders),
      warning: "笔记与附件可能互相引用，也可能被其他文档引用。可在每一项右侧撤回删除；仅会恢复所选项目，不会撤回其他本地修改。没有 Git 历史版本的新文件请从 Obsidian 回收站恢复。",
      confirmText: "确认删除知识库内容",
      destructive: true
    });
  }

  private async confirmPublicMoves(moves: ReadonlyArray<RemoteDeletionGroups["moves"][number]>): Promise<boolean> {
    const paths = moves.map((move) => `${move.from}  →  ${move.to}`);
    return requestConfirmation(this.app, {
      title: "确认同步移动文件",
      message: `检测到以下 ${moves.length} 项公共文件移动：`,
      details: paths,
      warning: "Git 会将移动记录为删除旧路径和新增路径；Team Core 已将其识别为移动，而非内容删除。确认后会把新的位置同步给所有成员。",
      confirmText: "确认同步移动",
      destructive: false
    });
  }

  private async confirmConfigurationDeletion(paths: readonly string[], folders: readonly string[]) {
    return requestDeletionConfirmation(this.app, {
      title: "确认同步删除公共配置",
      message: `以下 ${paths.length} 项公共插件或共享配置删除会同步到所有成员：`,
      items: this.deletionRestoreItems(paths, folders),
      warning: "可在每一项右侧撤回删除；仅会恢复所选配置，不会撤回其他本地修改。请先与团队确认剩余的配置删除。",
      confirmText: "确认删除公共配置",
      destructive: true
    });
  }

  private async confirmPublicConfigurationChanges(changes: readonly PublicWorktreeChange[]): Promise<boolean> {
    const describe = (change: PublicWorktreeChange): string => `${change.status === "added" ? "新增" : "修改"} ${change.path}`;
    return requestConfirmation(this.app, {
      title: "确认同步公共插件配置",
      message: `以下 ${changes.length} 项公共插件或共享配置更改会同步到所有成员：`,
      details: changes.map(describe),
      warning: "这会更新团队成员的公共插件版本、设置、启用状态或同步白名单。请确认已与团队达成一致。",
      confirmText: "确认同步公共配置",
      destructive: false
    });
  }

  refreshAuthorDisplays(): void {
    void this.refreshNoteAuthors();
    for (const leaf of [...this.app.workspace.getLeavesOfType(DASHBOARD_VIEW_TYPE), ...this.app.workspace.getLeavesOfType(COMMIT_HISTORY_VIEW_TYPE)]) {
      const view = leaf.view;
      if (view instanceof TeamCoreDashboardView || view instanceof TeamCoreCommitHistoryView) void view.render();
    }
  }

  private hideAssetsInFileExplorer(): void {
    const apply = (): void => {
      const folderTitles = document.body?.findAll(".nav-files-container .nav-folder-title") ?? [];
      for (const title of folderTitles) {
        const folder = title.matchParent(".tree-item.nav-folder");
        if (!folder) continue;
        folder.toggleClass("team-core-assets-hidden", isHiddenAssetsFolderPath(title.getAttr("data-path") ?? ""));
      }
      const fileTitles = document.body?.findAll(".nav-files-container .nav-file-title") ?? [];
      for (const title of fileTitles) {
        const fileItem = title.matchParent(".tree-item.nav-file");
        if (!fileItem) continue;
        fileItem.toggleClass("team-core-assets-hidden", (title.getAttr("data-path") ?? "") === AGENTS_GUIDE_PATH);
      }
    };
    apply();
    const observer = new MutationObserver(apply);
    observer.observe(document.body, { attributes: true, attributeFilter: ["data-path"], childList: true, subtree: true });
    this.register(() => observer.disconnect());
  }

  private async refreshNoteAuthors(changed?: TFile): Promise<void> {
    const views = this.app.workspace.getLeavesOfType("markdown")
      .map((leaf) => leaf.view)
      .filter((view): view is MarkdownView => view instanceof MarkdownView && (!changed || view.file === changed));
    await Promise.all(views.map((view) => this.decorateNoteAuthors(view)));
  }

  private invalidateFileAuthors(): void {
    this.authorService.invalidate();
    void this.refreshNoteAuthors();
  }

  private createFileAuthorService(): FileAuthorService {
    const vault = createVaultAdapter(this.app.vault.adapter);
    const repository = new GitRepository(vault, this.teamCoreSettings, this.logger, this.app.vault.configDir);
    return new FileAuthorService(vault, repository, path => {
      this.coordinator.markManagedPathChanged(path);
      void this.refreshNoteAuthors();
    }, this.authorDisplayService(), this.app.vault);
  }

  private authorDisplayService(): AuthorDisplayService {
    return new AuthorDisplayService(this.teamCoreSettings.authorDisplayMappings);
  }

  private isPointerOverInlineAuthor(title: HTMLElement, clientX: number, clientY: number): boolean {
    if (!title.hasClass("team-core-inline-title-decorated")) return false;
    const range = title.ownerDocument.createRange();
    range.selectNodeContents(title);
    const rects = range.getClientRects();
    if (!rects.length) return false;
    const lastRect = rects[rects.length - 1];
    return clientX >= lastRect.right && clientY >= lastRect.top - 4 && clientY <= lastRect.bottom + 8;
  }

  private async decorateNoteAuthors(view: MarkdownView): Promise<void> {
    const file = view.file;
    const title = view.containerEl.querySelector<HTMLElement>(".inline-title");
    if (!file || !title) return;
    const authors = await this.authorService.getAuthors(file.path).catch((error: unknown) => {
      this.logger.warn("Unable to load note authors", { filepath: file.path, error });
      return [];
    });
    if (view.file?.path !== file.path || !title.isConnected) return;
    if (!authors.length) {
      title.removeClass("team-core-inline-title-decorated");
      title.removeClass("team-core-inline-title-unclaimed");
      title.removeClass("team-core-inline-author-hover");
      title.removeAttribute("data-team-core-authors");
      title.removeAttribute("aria-description");
      title.onmousemove = null;
      title.onmouseleave = null;
      title.onmousedown = null;
      return;
    }

    const isUnclaimed = authors.length === 1 && authors[0] === UNCLAIMED_AUTHOR;
    title.addClass("team-core-inline-title-decorated");
    title.toggleClass("team-core-inline-title-unclaimed", isUnclaimed);
    const authorLabel = isUnclaimed ? " - 待认领" : ` - ${authors.join("、")}`;
    title.setAttr("data-team-core-authors", authorLabel);
    title.setAttr("aria-description", isUnclaimed ? "待认领（点击修改作者）" : `作者：${authors.join("、")}（点击修改）`);

    title.onmousemove = (event) => {
      title.toggleClass("team-core-inline-author-hover", this.isPointerOverInlineAuthor(title, event.clientX, event.clientY));
    };
    title.onmouseleave = () => {
      title.removeClass("team-core-inline-author-hover");
    };
    title.onmousedown = (event) => {
      if (event.button !== 0 || !this.isPointerOverInlineAuthor(title, event.clientX, event.clientY)) return;
      event.preventDefault();
      event.stopPropagation();
      title.blur();
      void this.openQuickAuthorModal(file.path, authors);
    };
  }

  private async openQuickAuthorModal(filepath: string, currentAuthors: string[]): Promise<void> {
    const registry = await this.authorService.getRegistry([filepath], true).catch(() => createEmptyFileAuthorRegistry());
    const hasManualAssignment = Boolean(registry.files[filepath]?.length);
    const display = this.authorDisplayService();
    const known = new Set<string>();
    const currentUser = this.teamCoreSettings.gitUsername.trim();
    if (currentUser) known.add(display.display(currentUser));
    for (const mapped of Object.values(this.teamCoreSettings.authorDisplayMappings)) {
      if (mapped.trim()) known.add(mapped.trim());
    }
    for (const list of Object.values(registry.files)) {
      for (const name of list) known.add(display.display(name));
    }

    new QuickAuthorModal(this.app, {
      filepath,
      currentAuthors,
      hasManualAssignment,
      knownAuthors: [...known],
      onSave: async (authors) => {
        await this.authorService.setAuthors([filepath], authors);
        this.refreshAuthorDisplays();
      },
      onClear: async () => {
        await this.authorService.clearAuthors([filepath]);
        this.refreshAuthorDisplays();
      }
    }).open();
  }

  private removeNoteAuthorDecorations(): void {
    document.querySelectorAll<HTMLElement>(".team-core-inline-title-decorated").forEach((title) => {
      title.removeClass("team-core-inline-title-decorated");
      title.removeClass("team-core-inline-title-unclaimed");
      title.removeClass("team-core-inline-author-hover");
      title.removeAttribute("data-team-core-authors");
      title.removeAttribute("aria-description");
      title.onmousemove = null;
      title.onmouseleave = null;
      title.onmousedown = null;
    });
  }

  private updateSnapshot(snapshot: SyncSnapshot): void {
    const publicHistoryChanged = snapshot.publicHead !== this.latestSnapshot.publicHead;
    this.latestSnapshot = snapshot;
    for (const listener of this.snapshotListeners) listener(snapshot);
    this.mobileSession?.update(snapshot);
    if (publicHistoryChanged) {
      this.authorService.invalidate();
      void this.refreshNoteAuthors();
      for (const leaf of this.app.workspace.getLeavesOfType(DASHBOARD_VIEW_TYPE)) {
        if (leaf.view instanceof TeamCoreDashboardView) void leaf.view.render();
      }
    }
    if (!this.statusBar) return;
    const progress = snapshot.progress;
    const progressLabel = progress && progressDetail(progress);
    const labels = { uninitialized: "未初始化", synced: "已同步", "local-changes": "有本地修改", syncing: "同步中", conflict: "有冲突", offline: "离线", error: "同步错误" };
    const areas = snapshot.areas;
    const state = areas?.private && (areas.private.lastError || areas.public.lastError) && snapshot.state !== "syncing"
      ? `公共${labels[areas.public.state]} · 私人${labels[areas.private.state]}` : labels[snapshot.state];
    const author = snapshot.currentAuthor ? ` · 作者：${this.authorDisplayService().display(snapshot.currentAuthor)}` : "";
    const progressText = progress ? ` ${progress.overallPercent}%` : "";
    this.statusText.setText(`Oldeng Team Core：${state}${progressText}${author}`);
    if (progress) {
      this.statusProgress.max = 100;
      this.statusProgress.value = progress.overallPercent;
      this.statusProgress.hidden = false;
      this.statusProgress.setAttr("aria-label", `同步进度 ${progress.overallPercent}%，${progressLabel}`);
    } else {
      this.statusProgress.hidden = true;
      this.statusProgress.removeAttribute("aria-label");
    }
    const actionLabel = snapshot.state === "conflict" ? "点击解决同步冲突" : "点击立即同步";
    this.statusBar.setAttr("aria-label", progressLabel ? `${actionLabel}，${progressLabel}` : actionLabel);
    this.statusBar.setAttr("title", progressLabel ?? [areas?.public.lastError, areas?.private?.lastError, actionLabel].filter(Boolean).join("\n"));
  }

  async handleSyncAction(): Promise<void> {
    if (this.latestSnapshot.state === "conflict") {
      await this.openConflictEditor();
      return;
    }
    void this.pullQqInbox(false);
    if (this.mobileSession) await this.mobileSession.runManual(() => this.coordinator.runManual());
    else await this.coordinator.runManual();
  }

  async pullQqInbox(interactive: boolean): Promise<void> {
    if (!this.teamCoreSettings.gitUrl || !this.teamCoreSettings.gitUsername || !this.teamCoreSettings.gitPassword) {
      if (interactive) new Notice("请先配置 Git 远端 URL、个人 username 和团队密码");
      return;
    }
    if (this.pullingQqInbox) return;
    if (!interactive && Date.now() - this.lastQqInboxPullAt < 15_000) return;
    this.pullingQqInbox = true;
    this.lastQqInboxPullAt = Date.now();
    try {
      await this.refreshInboxRoute();
      const result = await pullRemoteInboxToPrivateNote(this.app, this.teamCoreSettings, {
        receipts: this.inboxReceipts,
        refreshRoute: () => this.refreshInboxRoute(),
        onReceiptCleanupError: (error) => this.logger.warn("Unable to compact confirmed inbox receipts", { error })
      });
      if (result.pulled > 0) {
        if (result.feedbackPulled > 0 && result.feedbackPulled === result.pulled) {
          new Notice(`已拉取 ${result.feedbackPulled} 条用户反馈到 ${result.notePath}`);
        } else if (result.feedbackPulled > 0) {
          new Notice(`已拉取 ${result.pulled} 条消息（含 ${result.feedbackPulled} 条用户反馈）到 ${result.notePath}`);
        } else {
          new Notice(`已拉取 ${result.pulled} 条灵感到 ${result.notePath}`);
        }
      } else if (interactive) {
        new Notice(result.acknowledged > 0 ? `已向服务器确认 ${result.acknowledged} 条本地已有消息` : "当前没有新的灵感");
      }
    } catch (error) {
      if (error instanceof VersionGateError) {
        this.openVersionUpgradeModal(error.policy, true, error.message);
      } else if (interactive || error instanceof InboxRouteError) {
        new Notice(error instanceof Error ? error.message : "拉取灵感失败", 8000);
      } else {
        this.logger.debug("静默拉取灵感跳过", { error: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      this.pullingQqInbox = false;
    }
  }

  async syncPrivateNotes(): Promise<void> {
    try {
      await this.coordinator.syncPrivateNotes();
      if (!this.mobileSession?.notified) new Notice("私人笔记同步完成");
    } catch (error) {
      new Notice(`私人笔记同步失败：${error instanceof Error ? error.message : String(error)}`, 10_000);
    }
  }

  async pullPrivateNotes(): Promise<void> {
    try {
      await this.coordinator.pullPrivateNotes();
      if (!this.mobileSession?.notified) new Notice("已从远端导入私人笔记");
    } catch (error) {
      new Notice(`导入私人笔记失败：${error instanceof Error ? error.message : String(error)}`, 10_000);
    }
  }

  async confirmPrivateRemoteOverwrite(): Promise<void> {
    if (!this.teamCoreSettings.privateSyncEnabled) { new Notice("请先在设置中启用“私人笔记多端同步”"); return; }
    const target = { ...this.teamCoreSettings };
    if (!await requestConfirmation(this.app, {
      title: "重置本地私人笔记",
      message: `本机「私人笔记/」将以个人网盘为准。删除或覆盖前，未同步文件会按原目录备份到本机 ${this.app.vault.configDir}/plugins/team-core/private-reset-backups/。备份校验失败会停止重置。不会上传或修改网盘。`,
      confirmText: "清空并从远端恢复",
      destructive: true
    })) return;
    try {
      await this.coordinator.resetPrivateNotes(target);
      if (!this.mobileSession?.notified) new Notice("本地私人笔记已从远端恢复");
    } catch (error) {
      new Notice(`重置私人笔记失败：${error instanceof Error ? error.message : String(error)}`, 10_000);
    }
  }

  openToolsMenu(): void {
    const items: TeamCoreToolItem[] = [
      { category: "视图与看板", label: "打开书架", description: "浏览私人和公共书架、共读批注与关联长文", keywords: "bookshelf library", run: () => void this.openBookshelf() },
      { category: "视图与看板", label: "新建书籍卡", description: "添加书名、封面与电子书", keywords: "new book", run: () => new BookNoteModal(this.app, this.books).open() },
      { category: "冲突与恢复", label: "解决同步冲突", description: "和队友改到同一段话时，点这里并排对比选择保留哪个版本", keywords: "conflict", run: () => void this.openConflictEditor() },
      { category: "视图与看板", label: "将当前笔记转为看板视图", description: "为当前打开的任意 Markdown 笔记启用看板视图（可随时切回原文）", keywords: "kanban convert board", run: () => void this.convertActiveNoteToKanban() },
      { category: "视图与看板", label: "新建空白看板", description: "在私人笔记目录新建一个包含灵感/在做/维护/放弃四列的看板", keywords: "kanban board new", run: () => void this.createNewKanbanBoard() },
      { category: "冲突与恢复", label: "重置本地并重新同步", description: "仅清空并恢复本机公共知识库，保留私人笔记及其同步记录", keywords: "reset overwrite", run: () => void this.confirmRemoteOverwrite() },
      { category: "附件", label: "下载全部远端附件", description: "为离线浏览下载全部公共附件，建议在空闲时使用", keywords: "attachment download", run: () => void this.downloadAllRemoteAttachments() },
      { category: "附件", label: "附件传输与本地缓存", description: "暂停、恢复下载，检查完整性，离线保留或释放公共附件缓存", keywords: "cache offline", run: () => new AttachmentManager(this.app, this.coordinator).open() },
      { category: "附件", label: "规范化全部附件", description: "批量整理所有公共图片名称与链接（仅在初次迁移或图片乱了时使用）", keywords: "normalize", run: () => void this.normalizeAllAttachments() },
      { category: "附件", label: "迁移已有公共附件到当前存储", description: "换了新图片存储后，把旧存储里的全部图片复制过来", keywords: "migrate s3 webdav", run: () => void this.migratePublicAttachments() },
      { category: "私人笔记", label: "仅同步私人笔记", description: "只通过你的个人网盘同步「私人笔记/」，不影响团队知识库", keywords: "private sync", run: () => void this.syncPrivateNotes() },
      { category: "私人笔记", label: "从远端导入私人笔记", description: "应用个人网盘的更新和删除，保留本机未同步的改动，不改动云端", keywords: "private pull", run: () => void this.pullPrivateNotes() },
      { category: "私人笔记", label: "重置私人笔记并重新同步", description: "先备份本机未同步文件，再从个人网盘恢复私人笔记", keywords: "private reset", run: () => void this.confirmPrivateRemoteOverwrite() },
      ...(desktopTools(Platform) ? [{ category: "AI 与诊断", label: "生成知识库 AI 规范与目录级配置", description: "手动重新生成本机 AI 规范与接入配置文件", keywords: "ai agents", run: () => void this.generateAiWorkspaceConfig() }] : []),
      { category: "AI 与诊断", label: "导出诊断日志", description: "导出不含密码和正文的排查日志，方便发给管理员定位问题", keywords: "diagnostics log export", run: () => void this.exportDiagnosticsFile() },
      { category: "AI 与诊断", label: "复制诊断信息", description: "复制脱敏诊断摘要到剪贴板发给管理员", keywords: "diagnostics copy", run: () => void this.copyDiagnostics() },
      { category: "管理员", label: "初始化并同步当前知识库", description: "仅限管理员建全新空团队库时用；普通成员请用「从远端知识库导入」", keywords: "init admin", run: () => void this.confirmInitialize() },
      { category: "管理员", label: "测试：清空远端 Git 与公共附件", description: "仅用于测试环境，会清空云端测试数据（有二次确认，正式库勿点）", keywords: "clear test admin", run: () => this.confirmClearRemote() }
    ];
    new TeamCoreToolsModal(this.app, items).open();
  }

  async downloadAllRemoteAttachments(): Promise<void> {
    new Notice("正在检查并下载远端附件…");
    try {
      await this.coordinator.downloadAllAttachments();
      new Notice("远端附件已同步完成");
    } catch (error) {
      new Notice(`下载远端附件失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async normalizeAllAttachments(): Promise<void> {
    await this.coordinator.normalizeAllAttachments();
  }

  async openConflictEditor(): Promise<void> {
    if (this.conflictEditor || this.openingConflictEditor) return;
    this.openingConflictEditor = true;
    try {
      const session = await this.coordinator.getConflictEditorSession();
      if (!session.files.length) {
        new Notice("当前没有待解决的同步冲突");
        return;
      }
      const modal = new ConflictEditorModal(this.app, session, async (resolutions) => {
        const result = await this.coordinator.resolveConflicts(resolutions);
        const snapshot = result.areas?.public ?? result;
        if (snapshot.state === "synced") new Notice("冲突已解决并完成同步");
        else if (snapshot.state === "conflict") new Notice("合并提交已保存，但远端又产生了新冲突，请重新打开冲突编辑器", 10_000);
        else if (snapshot.state === "error" || snapshot.state === "offline") new Notice(`合并提交已保存，后续同步未完成：${snapshot.lastError ?? "请稍后重试"}`, 10_000);
        else new Notice("冲突已解决，合并提交将在下次同步时推送");
      }, () => {
        if (this.conflictEditor === modal) this.conflictEditor = undefined;
      });
      this.conflictEditor = modal;
      modal.open();
    } catch (error) {
      new Notice(error instanceof Error ? error.message : String(error), 10_000);
    } finally {
      this.openingConflictEditor = false;
    }
  }

  async openKanban(): Promise<void> {
    const active = this.app.workspace.getActiveFile();
    if (active && active.extension === "md") {
      const content = await this.app.vault.cachedRead(active);
      if (isKanbanBoardFrontmatter(content)) {
        await this.openFileInKanban(active);
        return;
      }
    }

    const boardFiles: TFile[] = [];
    for (const file of this.app.vault.getMarkdownFiles()) {
      if (this.isKanbanFileByCache(file)) boardFiles.push(file);
    }
    boardFiles.sort((a, b) => b.stat.mtime - a.stat.mtime);

    interface BoardPickerOption {
      kind: "file" | "convert-active" | "create-new";
      label: string;
      desc: string;
      file?: TFile;
    }

    const options: BoardPickerOption[] = boardFiles.map((file) => ({
      kind: "file",
      label: file.basename,
      desc: file.path,
      file
    }));
    if (active && active.extension === "md") {
      options.push({
        kind: "convert-active",
        label: `将当前笔记转为看板：${active.basename}`,
        desc: active.path,
        file: active
      });
    }
    options.push({
      kind: "create-new",
      label: "新建空白看板",
      desc: `在 ${PRIVATE_FOLDER}/ 中创建一个新的看板笔记`
    });

    class KanbanPickerModal extends FuzzySuggestModal<BoardPickerOption> {
      constructor(app: App, private readonly items: BoardPickerOption[], private readonly onPick: (opt: BoardPickerOption) => void) {
        super(app);
        this.setPlaceholder("选择要打开的看板，或将当前笔记转为看板…");
      }
      getItems(): BoardPickerOption[] { return this.items; }
      getItemText(item: BoardPickerOption): string { return `${item.label} ${item.desc}`; }
      renderSuggestion(match: FuzzyMatch<BoardPickerOption>, el: HTMLElement): void {
        const row = el.createDiv({ cls: "team-core-tool-item" });
        row.createDiv({ text: match.item.label, cls: "team-core-tool-title" });
        row.createDiv({ text: match.item.desc, cls: "team-core-tool-desc" });
      }
      onChooseItem(item: BoardPickerOption): void { this.onPick(item); }
    }

    new KanbanPickerModal(this.app, options, (picked) => {
      if (picked.kind === "file" && picked.file) {
        void this.openFileInKanban(picked.file);
      } else if (picked.kind === "convert-active" && picked.file) {
        void this.openFileInKanban(picked.file);
      } else {
        void this.createNewKanbanBoard();
      }
    }).open();
  }

  async convertActiveNoteToKanban(): Promise<void> {
    const active = this.app.workspace.getActiveFile();
    if (!active || active.extension !== "md") {
      new Notice("请先打开一篇 Markdown 笔记");
      return;
    }
    await this.openFileInKanban(active);
  }

  private async ensurePrivateFolder(): Promise<void> {
    if (await this.app.vault.adapter.exists(PRIVATE_FOLDER)) return;
    assertPrivateRootCanBeCreated(this.teamCoreSettings.privateSyncState);
    await this.app.vault.createFolder(PRIVATE_FOLDER);
  }

  async createNewKanbanBoard(): Promise<void> {
    try { await this.ensurePrivateFolder(); }
    catch (error) { new Notice(`无法创建看板：${error instanceof Error ? error.message : String(error)}`); return; }
    let idx = 1;
    let candidate = `${PRIVATE_FOLDER}/新建看板.md`;
    while (this.app.vault.getAbstractFileByPath(candidate)) {
      idx += 1;
      candidate = `${PRIVATE_FOLDER}/新建看板 ${idx}.md`;
    }
    const created = await this.app.vault.create(candidate, newNoteText(candidate,createDefaultKanbanMarkdown(),currentAuthorName(this.teamCoreSettings)));
    await this.openFileInKanban(created);
  }

  private isKanbanFileByCache(file: TFile): boolean {
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    return Boolean(fm && ("kanban-plugin" in fm || "team-core-board" in fm));
  }

  private refreshKanbanHeaderButtons(): void {
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      if (!(leaf.view instanceof MarkdownView)) continue;
      const actionsEl = leaf.view.containerEl.querySelector<HTMLElement>(".view-actions");
      if (!actionsEl) continue;
      const file = leaf.view.file;

      const existingOutline = actionsEl.querySelector<HTMLElement>(".team-core-switch-outline-mindmap-action");
      if (!file || !desktopTools(Platform)) {
        existingOutline?.remove();
      } else if (!existingOutline) {
        const outlineBtn = createEl("button", {
          type: "button",
          cls: "clickable-icon view-action team-core-switch-outline-mindmap-action",
          attr: { "aria-label": "切换为大纲导图撰文" }
        });
        setIcon(outlineBtn, "network");
        setTooltip(outlineBtn, "切换为大纲导图撰文", { placement: "bottom" });
        outlineBtn.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          const currentFile = leaf.view instanceof MarkdownView ? leaf.view.file : null;
          if (currentFile) void this.openFileInOutlineMindmap(currentFile, leaf);
        });
        actionsEl.prepend(outlineBtn);
      }

      const existing = actionsEl.querySelector<HTMLElement>(".team-core-switch-kanban-action");
      if (!file || !this.isKanbanFileByCache(file)) {
        existing?.remove();
        continue;
      }
      if (existing) continue;
      const btn = createEl("button", {
        type: "button",
        cls: "clickable-icon view-action team-core-switch-kanban-action",
        attr: { "aria-label": "切换为看板视图" }
      });
      setIcon(btn, "kanban");
      setTooltip(btn, "切换为看板视图", { placement: "bottom" });
      btn.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        const currentFile = leaf.view instanceof MarkdownView ? leaf.view.file : null;
        if (currentFile) void this.openFileInKanban(currentFile, leaf);
      });
      actionsEl.prepend(btn);
    }
  }

  private async openFileInOutlineMindmap(file: TFile, targetLeaf?: WorkspaceLeaf): Promise<void> {
    if (this.teamCoreSettings.lazyAttachments) {
      void this.coordinator.ensureAttachmentsForFile(file);
    }
    const existingLeaf = targetLeaf ?? this.app.workspace.getLeavesOfType(OUTLINE_MINDMAP_VIEW_TYPE)
      .find((leaf) => (leaf.view instanceof OutlineMindmapView && leaf.view.file?.path === file.path)
        || leaf.getViewState().state?.file === file.path);
    const leaf = existingLeaf ?? this.app.workspace.getLeaf(false);
    await leaf.setViewState({ type: OUTLINE_MINDMAP_VIEW_TYPE, active: true, state: { file: file.path } });
    await this.app.workspace.revealLeaf(leaf);
  }

  private async openOutlineLeafAsMarkdown(leaf: WorkspaceLeaf, file: TFile): Promise<void> {
    await leaf.setViewState({ type: "markdown", active: true, state: { file: file.path } });
    this.refreshKanbanHeaderButtons();
  }

  private async toggleOutlineMindmapView(): Promise<void> {
    const activeOutline = this.app.workspace.getActiveViewOfType(OutlineMindmapView);
    if (activeOutline?.file) {
      await this.openOutlineLeafAsMarkdown(activeOutline.leaf, activeOutline.file);
      return;
    }
    const activeMd = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (activeMd?.file) {
      await this.openFileInOutlineMindmap(activeMd.file, activeMd.leaf);
      return;
    }
    const activeFile = this.app.workspace.getActiveFile();
    if (activeFile && activeFile.extension === "md") {
      await this.openFileInOutlineMindmap(activeFile);
      return;
    }
    new Notice("请先打开一篇 Markdown 笔记");
  }

  private async setKanbanPreferredMode(file:TFile, mode:OpenMode): Promise<void> {
    const current = boardOpenMode(await this.app.vault.cachedRead(file));
    const legacy = this.teamCoreSettings.kanbanPreferredModes[file.path];
    if (!current && !legacy && mode === "kanban" && !this.isLegacyKanbanPluginEnabled()) return;
    if (current !== mode) {
      await this.app.vault.process(file,text=>setBoardOpenMode(text,mode));
    }
    if (this.teamCoreSettings.kanbanPreferredModes[file.path]) {
      delete this.teamCoreSettings.kanbanPreferredModes[file.path];
      await this.saveSettings();
    }
  }

  private async ensureKanbanFrontmatter(file: TFile): Promise<void> {
    const content = await this.app.vault.read(file);
    if (isKanbanBoardFrontmatter(content)) return;
    await this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
      if (!("kanban-plugin" in fm) && !("team-core-board" in fm)) {
        fm["kanban-plugin"] = "board";
      }
    });
  }

  private readonly markdownFallback = new WeakMap<WorkspaceLeaf,TFile>();

  private async openFileInKanban(file: TFile, targetLeaf?: WorkspaceLeaf): Promise<void> {
    await this.ensureKanbanFrontmatter(file);
    try { await this.setKanbanPreferredMode(file, "kanban"); }
    catch { new Notice("无法保存看板打开方式，请检查文末的看板设置。"); }
    const existingLeaf = targetLeaf ?? this.app.workspace.getLeavesOfType(KANBAN_VIEW_TYPE)
      .find((leaf) => (leaf.view instanceof TeamCoreKanbanView && leaf.view.file?.path === file.path)
        || leaf.getViewState().state?.file === file.path);
    const leaf = existingLeaf ?? this.app.workspace.getLeaf(false);
    this.markdownFallback.delete(leaf);
    await leaf.setViewState({ type: KANBAN_VIEW_TYPE, active: true, state: { file: file.path } });
    await this.app.workspace.revealLeaf(leaf);
  }

  private async openKanbanLeafAsMarkdown(leaf: WorkspaceLeaf): Promise<void> {
    const file = leaf.view instanceof TeamCoreKanbanView ? leaf.view.file : null;
    if (!file) return;
    try {
      if (leaf.view instanceof TeamCoreKanbanView) await leaf.view.openAsMarkdown();
      await this.setKanbanPreferredMode(file, "markdown");
    } catch {
      this.markdownFallback.set(leaf,file);
      new Notice("无法保存看板打开方式，已临时打开原文。请检查文末的看板设置。");
    }
    await leaf.setViewState({ type: "markdown", active: true, state: { file: file.path } });
    this.refreshKanbanHeaderButtons();
  }

  private isLegacyKanbanPluginEnabled(): boolean {
    const plugins = (this.app as unknown as { plugins?: { enabledPlugins?: Set<string> } }).plugins;
    return Boolean(plugins?.enabledPlugins?.has("obsidian-kanban"));
  }

  private async maybeOpenFileAsKanban(file: TFile, explicitLeaf?: WorkspaceLeaf): Promise<void> {
    if (file.extension !== "md") return;

    const candidateLeaves = explicitLeaf
      ? [explicitLeaf]
      : this.app.workspace.getLeavesOfType("markdown");
    const targetLeaf = candidateLeaves.find(
      (leaf) => leaf.view instanceof MarkdownView && leaf.view.file?.path === file.path
    );
    if (!targetLeaf || this.markdownFallback.get(targetLeaf) === file) return;

    const content = await this.app.vault.cachedRead(file);
    if (!isKanbanBoardFrontmatter(content)) return;
    const preferred = boardOpenMode(content) ?? this.teamCoreSettings.kanbanPreferredModes[file.path];
    if (preferred === "markdown" || (!preferred && this.isLegacyKanbanPluginEnabled())) return;
    if (!(targetLeaf.view instanceof MarkdownView) || targetLeaf.view.file !== file) return;
    await targetLeaf.setViewState({ type: KANBAN_VIEW_TYPE, active: true, state: { file: file.path } });
  }

  async openBookshelf(): Promise<void> {
    blurAndroidEditor(activeDocument);
    const leaf = this.app.workspace.getLeavesOfType(BOOKSHELF_VIEW_TYPE)[0] ?? this.app.workspace.getLeaf("tab");
    await leaf.setViewState({ type: BOOKSHELF_VIEW_TYPE, active: true });
    await this.app.workspace.revealLeaf(leaf);
  }

  async openMindmap(): Promise<void> {
    const leaf = this.app.workspace.getLeavesOfType(MINDMAP_VIEW_TYPE)[0] ?? this.app.workspace.getLeaf(true);
    await leaf.setViewState({ type: MINDMAP_VIEW_TYPE, active: true });
    await this.app.workspace.revealLeaf(leaf);
  }

  async openDashboard(): Promise<void> {
    const leaf = this.app.workspace.getLeaf(true);
    await leaf.setViewState({ type: DASHBOARD_VIEW_TYPE, active: true });
    await this.app.workspace.revealLeaf(leaf);
  }

  async openCommitHistory(): Promise<void> {
    const leaf = this.app.workspace.getLeaf(true);
    await leaf.setViewState({ type: COMMIT_HISTORY_VIEW_TYPE, active: true });
    await this.app.workspace.revealLeaf(leaf);
  }

  private async readHeadText(path: string): Promise<string | undefined> {
    if (!this.teamCoreSettings.gitUrl) return undefined;
    try {
      const repo = new GitRepository(
        createVaultAdapter(this.app.vault.adapter),
        this.teamCoreSettings,
        this.logger,
        this.app.vault.configDir
      );
      const bytes = await repo.readHeadFile(path);
      if (!bytes) return undefined;
      return new TextDecoder("utf-8").decode(bytes);
    } catch {
      return undefined;
    }
  }

  async openLocalChanges(): Promise<void> {
    const leaf = this.app.workspace.getLeaf(true);
    await leaf.setViewState({ type: LOCAL_CHANGES_VIEW_TYPE, active: true });
    await this.app.workspace.revealLeaf(leaf);
  }

  async confirmInitialize(): Promise<void> {
    const target = { ...this.teamCoreSettings };
    if (!this.teamCoreSettings.gitUrl) { new Notice("请先配置 Git 远端 URL"); return; }
    try {
      const info = await this.coordinator.inspectConnection();
      if (info.remoteHasCommits) {
        const configuredRemote = this.teamCoreSettings.gitUrl.replace(/\/+$/, "");
        const localRemote = info.localRemoteUrl?.replace(/\/+$/, "");
        if (!info.localRepository || localRemote !== configuredRemote) {
          new Notice("远端仓库已有内容。请使用“从远端知识库导入”，不要重复初始化当前知识库。");
          return;
        }
        if (!await requestConfirmation(this.app, {
          title: "继续同步现有仓库",
          message: "远端仓库已有内容，将按普通同步流程合并本地与远端更改。是否继续？",
          confirmText: "继续同步"
        })) return;
        await this.coordinator.syncPublicNotes(target);
        new Notice("已执行同步；请查看状态栏确认结果");
        return;
      }
      if (!await requestConfirmation(this.app, {
        title: "初始化知识库",
        message: "检测到你要初始化当前知识库并推送到远端，是否继续？",
        confirmText: "初始化并同步"
      })) return;
      await this.coordinator.initializeEmptyRemote(target);
      if (!this.mobileSession?.notified) new Notice("知识库已初始化并同步");
    }
    catch (error) { new Notice(`初始化失败：${error instanceof Error ? error.message : String(error)}`); }
  }

  async confirmClone(): Promise<void> {
    const target = { ...this.teamCoreSettings };
    if (!this.teamCoreSettings.gitUrl) { new Notice("请先配置 Git 远端 URL"); return; }
    try {
      const info = await this.coordinator.inspectConnection();
      if (!info.remoteHasCommits) {
        new Notice("远端仓库为空，请使用“初始化并同步当前知识库”。");
        return;
      }
      const configuredRemote = this.teamCoreSettings.gitUrl.replace(/\/+$/, "");
      const localRemote = info.localRemoteUrl?.replace(/\/+$/, "");
      if (info.localRepository && localRemote === configuredRemote) {
        new Notice("当前知识库已连接该远端。“从远端知识库导入”不会覆盖本地；需要完整重新下载时，请使用“重置本地并重新同步”。", 10_000);
        return;
      }
      if (!info.localHasManagedFiles && !info.localRepository) {
        if (!await requestConfirmation(this.app, {
          title: "导入远端知识库",
          message: "本机公共区为空，将从团队远端导入。私人笔记和个人网盘均不受影响。是否继续？",
          confirmText: "开始导入"
        })) return;
        await this.coordinator.cloneRemote(target);
      } else {
        if (!await this.confirmLocalReset("确认重置本地知识库")) return;
        await this.coordinator.resetPublicNotes(target);
      }
      if (!this.mobileSession?.notified) new Notice("远端知识库已导入");
    }
    catch (error) { new Notice(`导入失败：${error instanceof Error ? error.message : String(error)}`); }
  }

  private confirmLocalReset(title: string): Promise<boolean> {
    const path = this.coordinator.getVaultBasePath();
    return requestConfirmation(this.app, {
      title,
      message: "将清空本机公共知识库和 Git 元数据，再从团队远端恢复。不会先上传本机修改，也不会改动远端。\n\n私人笔记、私人同步记录和个人网盘均会保留。",
      warning: `请先自行备份到知识库外。${path ? `需要备份的知识库：${path}` : ""}`,
      confirmText: "清空并重新同步",
      destructive: true
    });
  }

  async confirmRemoteOverwrite(): Promise<void> {
    const target = { ...this.teamCoreSettings };
    if (!this.teamCoreSettings.gitUrl) { new Notice("请先配置 Git 远端 URL"); return; }
    try {
      const info = await this.coordinator.inspectConnection();
      if (!info.remoteHasCommits) {
        new Notice("远端仓库为空，无法重新同步。请使用“初始化并同步当前知识库”。");
        return;
      }
      if (!await this.confirmLocalReset("重置本地知识库并重新同步")) return;
      await this.coordinator.resetPublicNotes(target);
      if (!this.mobileSession?.notified) new Notice("已重置本地知识库并从远端重新同步");
    } catch (error) { new Notice(`重新同步失败：${error instanceof Error ? error.message : String(error)}`, 10_000); }
  }

  confirmClearRemote(): void {
    const target = { ...this.teamCoreSettings };
    new ClearRemoteConfirmationModal(this.app, target, async () => {
      const result = await this.coordinator.clearRemoteData(target);
      const git = result.deletedGitBranch ? "远端 Git main 已删除" : "远端 Git main 原本为空";
      const attachments = `删除 ${result.deletedS3Objects} 个 Oldeng Team Core 公共附件对象`;
      new Notice(`测试数据已清空：${git}，${attachments}。本地笔记和附件已保留。`, 10_000);
    }).open();
  }

  async migratePublicAttachments(): Promise<void> {
    try {
      const count = await this.coordinator.migratePublicAttachmentsToConfiguredStore();
      new Notice(count ? `已将 ${count} 个公共附件迁移到当前存储` : "没有需要迁移的公共附件");
    } catch (error) {
      new Notice(`迁移公共附件失败：${error instanceof Error ? error.message : String(error)}`, 10_000);
    }
  }

  async copyDiagnostics(): Promise<void> {
    const diagnostics = this.logger.exportText({
      pluginVersion: this.manifest.version,
      state: this.latestSnapshot.state,
      progress: this.latestSnapshot.progress,
      pendingFiles: this.latestSnapshot.pendingFiles,
      pendingAssets: this.latestSnapshot.pendingAssets,
      lastSyncAt: this.latestSnapshot.lastSyncAt,
      lastError: this.latestSnapshot.lastError
    });
    try {
      await navigator.clipboard.writeText(diagnostics);
      new Notice("已复制脱敏诊断日志");
    } catch (error) {
      this.logger.warn("无法写入系统剪贴板，打开诊断日志窗口", { error: String(error) });
      new DiagnosticsModal(this.app, diagnostics).open();
    }
  }

  async exportDiagnosticsFile(): Promise<void> {
    const diagnostics = this.logger.exportText({
      pluginVersion: this.manifest.version,
      state: this.latestSnapshot.state,
      progress: this.latestSnapshot.progress,
      pendingFiles: this.latestSnapshot.pendingFiles,
      pendingAssets: this.latestSnapshot.pendingAssets,
      lastSyncAt: this.latestSnapshot.lastSyncAt,
      lastError: this.latestSnapshot.lastError
    });
    const filename = `team-core-diagnostics-${new Date().toISOString().replace(/[.:]/g, "-")}.json`;
    const path = `${PRIVATE_FOLDER}/${filename}`;
    try {
      await this.ensurePrivateFolder();
      await this.app.vault.create(path, diagnostics);
      new Notice(`诊断日志已保存：${path}`, 10_000);
    } catch (error) {
      this.logger.error("无法保存诊断日志文件", { path, error: String(error) });
      new Notice(`诊断日志保存失败：${error instanceof Error ? error.message : String(error)}`, 10_000);
    }
  }

  private openRestartRequiredModal(): void {
    if (this.restartRequiredModalOpen) return;
    this.restartRequiredModalOpen = true;
    new RestartRequiredModal(this.app, () => { this.restartRequiredModalOpen = false; }).open();
  }

  private async checkVersionPolicy(): Promise<void> {
    const result = await checkRemoteVersionPolicy(this.teamCoreSettings, this.manifest.version);
    if (!result || result.status === "ok") return;
    if (result.status === "blocked") {
      this.openVersionUpgradeModal(result.policy, true);
      return;
    }
    const latest = result.policy.latestVersion ?? "";
    if (latest && latest === this.notifiedUpdateVersion) return;
    this.notifiedUpdateVersion = latest;
    this.openVersionUpgradeModal(result.policy, false);
  }

  private openVersionUpgradeModal(policy: VersionPolicy, required: boolean, customMessage?: string): void {
    if (this.versionUpgradeModalOpen) return;
    this.versionUpgradeModalOpen = true;
    new VersionUpgradeModal(this.app, this.manifest.version, policy, required, customMessage, () => {
      this.versionUpgradeModalOpen = false;
    }).open();
  }

  private persistDiagnosticLogs(entries: readonly LogEntry[]): void {
    void this.files.diagnostics.update({ entries: [...entries] }).catch((error: unknown) => {
      console.warn("[Oldeng Team Core] 无法持久化诊断日志", error);
    });
  }
}

class ClearRemoteConfirmationModal extends Modal {
  constructor(private readonly hostApp: App, private readonly settings: TeamCoreSettings, private readonly onConfirm: () => Promise<void>) {
    super(hostApp);
  }

  onOpen(): void {
    this.titleEl.setText("确认清空远端测试数据");
    this.contentEl.empty();
    this.contentEl.createEl("p", { text: "此操作不可撤销。将删除远端 Git main，并删除当前公共附件存储中由本插件管理的全部附件对象。" });
    const targets = this.contentEl.createEl("ul", { cls: "team-core-clear-targets" });
    targets.createEl("li", { text: `Git：${safeRemoteLabel(this.settings.gitUrl)}` });
    const attachmentTarget = this.settings.attachmentStorageProvider === "webdav"
      ? `WebDAV：${this.settings.attachmentWebdavUrl || "未配置"}/oldeng-team-core-attachments/v1/sha256/`
      : `S3：${this.settings.s3Bucket || "未配置"}/${[this.settings.s3Prefix.replace(/^\/+|\/+$/g, ""), "sha256/"].filter(Boolean).join("/")}`;
    targets.createEl("li", { text: attachmentTarget });
    this.contentEl.createEl("p", { text: "“私人笔记”文件夹、知识库中的本地笔记和本地附件不会删除；本地 Git 元数据会重置，避免自动同步把测试内容立即推回远端。", cls: "team-core-clear-note" });
    const status = this.contentEl.createEl("p", { cls: "team-core-clear-status" });
    const actions = this.contentEl.createDiv("team-core-clear-actions");
    const cancel = new ButtonComponent(actions).setButtonText("取消").onClick(() => this.close());
    const confirm = new ButtonComponent(actions)
      .setButtonText("确认清空")
      .setCta()
      .onClick(async () => {
        cancel.setDisabled(true);
        confirm.setDisabled(true);
        status.setText("正在清空远端数据，请勿关闭 Obsidian……");
        try {
          await this.onConfirm();
          this.close();
        } catch (error) {
          status.setText(`清空失败：${error instanceof Error ? error.message : String(error)}`);
          cancel.setDisabled(false);
          confirm.setDisabled(false);
        }
      });
    confirm.buttonEl.addClass("team-core-destructive-button");
  }
}

class RestartRequiredModal extends Modal {
  constructor(private readonly hostApp: App, private readonly onDismiss: () => void) {
    super(hostApp);
  }

  onOpen(): void {
    this.modalEl.addClass("team-core-restart-modal");
    this.titleEl.setText("需要重启 Obsidian");
    this.contentEl.createEl("p", { text: "同步已完成，公共插件文件或启用状态已更新。重启 Obsidian 后，插件更改才会生效。" });
    const actions = this.contentEl.createDiv("team-core-restart-actions");
    new ButtonComponent(actions).setButtonText("稍后重启").onClick(() => this.close());
    if (!Platform.isMobile) {
      new ButtonComponent(actions)
        .setButtonText("立即重启")
        .setCta()
        .onClick(() => {
          const restartable = this.hostApp as App & { relaunch?: () => void };
          if (typeof restartable.relaunch !== "function") {
            new Notice("当前 Obsidian 版本不支持从插件重启，请手动重启应用。");
            return;
          }
          restartable.relaunch();
        });
    } else {
      new ButtonComponent(actions).setButtonText("知道了").setCta().onClick(() => this.close());
    }
  }

  onClose(): void {
    this.contentEl.empty();
    this.onDismiss();
  }
}

class VersionUpgradeModal extends Modal {
  constructor(
    hostApp: App,
    private readonly currentVersion: string,
    private readonly policy: VersionPolicy,
    private readonly required: boolean,
    private readonly customMessage: string | undefined,
    private readonly onDismiss: () => void
  ) {
    super(hostApp);
  }

  onOpen(): void {
    this.modalEl.addClass("team-core-restart-modal");
    this.titleEl.setText(this.required ? "请先更新插件版本" : "发现新版本");
    const targetVersion = this.required
      ? (this.policy.minVersion ?? this.policy.latestVersion ?? "")
      : (this.policy.latestVersion ?? "");
    const message = this.customMessage || this.policy.message || (this.required
      ? `当前插件版本（${this.currentVersion}）低于团队服务器最低要求${targetVersion ? `（${targetVersion}）` : ""}，已暂停同步。请更新插件并重启 Obsidian 后继续使用。`
      : `当前插件版本为 ${this.currentVersion}，团队已发布新版本${targetVersion ? `（${targetVersion}）` : ""}，建议尽快更新以获取最新功能与兼容性改进。`);
    this.contentEl.createEl("p", { text: message });
    const actions = this.contentEl.createDiv("team-core-restart-actions");
    new ButtonComponent(actions).setButtonText(this.required ? "稍后处理" : "暂不更新").onClick(() => this.close());
    const url = this.policy.downloadUrl?.trim();
    if (url && /^https?:\/\//i.test(url)) {
      new ButtonComponent(actions)
        .setButtonText("打开更新页面")
        .setCta()
        .onClick(() => {
          window.open(url, "_blank", "noopener,noreferrer");
          this.close();
        });
    }
  }

  onClose(): void {
    this.contentEl.empty();
    this.onDismiss();
  }
}

function safeRemoteLabel(value: string): string {
  try {
    const url = new URL(value.trim());
    url.username = "";
    url.password = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return value.trim() ? "已配置的 Git 仓库" : "未配置";
  }
}
