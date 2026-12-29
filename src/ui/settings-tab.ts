import { AbstractInputSuggest, Notice, Platform, PluginSettingTab, Setting, TFile, setIcon, setTooltip, type App, type Plugin, type SettingDefinition, type SettingDefinitionItem } from "obsidian";
import { desktopTools } from "../mobile-board";
import { applyFetchedTeamSettings, exportPrivateSettings, exportSettings, importSettings } from "../config";
import type { TeamCoreSettings } from "../types";
import { createVaultAdapter, isPrivatePath } from "../vault";
import type { SyncCoordinator } from "../sync";
import { listLocalCommunityPlugins, readSharedPluginDocument, readSharedPluginIds } from "../shared-plugins";
import { requestConfirmation } from "../confirm";
import { AGENTS_GUIDE_PATH, AGENTS_RULES_PATH, PRIVATE_FOLDER } from "../constants";
import { buildDefaultAgentsRules } from "../agents-guide";
import type { AiBridgeRuntimeInfo } from "../ai-bridge";
import { renderAiClient, clientAliases } from "./ai-client-settings";
import { segments } from "./segments";
import { windowsPdfMenu } from "../windows-pdf";
import { fetchRemoteTeamConfig, pushRemoteTeamConfig } from "../remote-config";
import { DEFAULT_INBOX_NOTE_PATH, extractNoteSections, resolveInboxTargetPath } from "../inbox-pull";
import { AgentsRulesModal, AuthorDisplayMappingsModal, SharedPluginsModal } from "./settings-modals";
import { MINDMAP_ICON } from "./shared";

const resetDescription = "仅重建本机公共知识库，保留私人笔记及其同步记录。请先备份未同步的公共改动。";
const followDescription = "日常手动同步团队笔记时，也通过个人网盘同步私人笔记。公共库的初始化、导入和重置不处理私人笔记。关闭此项不影响私人笔记的自动同步。";
const privateImportDescription = "应用个人网盘的更新和删除，保留本机独有的文件和未同步改动，不向网盘推送。";
const privateTransferDescription = "私人配置串含个人网盘凭据和「随公共知识库一并同步」的选择，未经加密。仅在自己的设备间传递。";
const cloneDescription = "新成员首次加入时，把团队文章和公共插件导入空白库。公共附件默认按需下载。";
const diagnosticsDescription = "脱敏日志会导出到「私人笔记/」，启用私人同步后也会同步到个人网盘。发送前请核对文件名和路径。";
const remoteConfigDescription = "用上方的个人用户名和团队密码登录配置服务器。团队口令仅用于在本机解密配置。";

type TeamCorePluginHost = Plugin & {
  teamCoreSettings: TeamCoreSettings;
  coordinator: SyncCoordinator;
  saveSettings(): Promise<void>;
  refreshInboxRoute(select: boolean, change?:Partial<import("../inbox-routing").InboxTarget>): Promise<void>;
  handleSyncAction(): Promise<void>;
  pullQqInbox(notifyWhenEmpty?: boolean): Promise<void>;
  openConflictEditor(): Promise<void>;
  downloadAllRemoteAttachments(): Promise<void>;
  normalizeAllAttachments(): Promise<void>;
  migratePublicAttachments(): Promise<void>;
  syncPrivateNotes(): Promise<void>;
  pullPrivateNotes(): Promise<void>;
  confirmPrivateRemoteOverwrite(): Promise<void>;
  openKanban(): Promise<void>;
  openMindmap(): Promise<void>;
  openDashboard(): Promise<void>;
  openCommitHistory(): Promise<void>;
  openLocalChanges(): Promise<void>;
  confirmClone(): Promise<void>;
  confirmInitialize(): Promise<void>;
  confirmClearRemote(): void;
  copyDiagnostics(): Promise<void>;
  exportDiagnosticsFile(): Promise<void>;
  refreshAuthorDisplays(): void;
  confirmRemoteOverwrite(): Promise<void>;
  getAiBridgeRuntimeInfo(): AiBridgeRuntimeInfo;
  generateAiWorkspaceConfig(): Promise<string[]>;
  copyClipperPairingCode(): Promise<void>;
};

type TextSettingKey = "gitUrl" | "gitUsername" | "gitPassword" | "s3Endpoint" | "s3Region" | "s3Bucket" | "s3Prefix" | "s3AccessKey" | "s3SecretKey" | "attachmentWebdavUrl" | "attachmentWebdavUsername" | "attachmentWebdavPassword" | "ttsEndpoint" | "ttsApiKey" | "ttsModel";
type PrivateTextSettingKey = "privateWebdavUrl" | "privateWebdavUsername" | "privateWebdavPassword" | "privateS3Endpoint" | "privateS3Region" | "privateS3Bucket" | "privateS3Prefix" | "privateS3AccessKey" | "privateS3SecretKey";

class PrivateNotePathSuggest extends AbstractInputSuggest<string> {
  constructor(
    app: App,
    private readonly inputEl: HTMLInputElement,
    private readonly getCandidates: () => string[],
    private readonly onPick: (fullPath: string) => void
  ) {
    super(app, inputEl);
  }

  getSuggestions(query: string): string[] {
    const q = query.trim().toLowerCase();
    const all = this.getCandidates();
    if (!q) return all.slice(0, 30);
    return all
      .filter((path) => {
        const display = path.startsWith(`${PRIVATE_FOLDER}/`) ? path.slice(PRIVATE_FOLDER.length + 1).replace(/\.md$/i, "") : path;
        return display.toLowerCase().includes(q) || path.toLowerCase().includes(q);
      })
      .slice(0, 30);
  }

  renderSuggestion(path: string, el: HTMLElement): void {
    const display = path.startsWith(`${PRIVATE_FOLDER}/`) ? path.slice(PRIVATE_FOLDER.length + 1).replace(/\.md$/i, "") : path;
    el.setText(display);
  }

  selectSuggestion(path: string): void {
    const display = path.startsWith(`${PRIVATE_FOLDER}/`) ? path.slice(PRIVATE_FOLDER.length + 1).replace(/\.md$/i, "") : path;
    this.inputEl.value = display;
    this.close();
    this.onPick(path);
  }
}

export class TeamCoreSettingTab extends PluginSettingTab {
  private readonly teamCorePlugin: TeamCorePluginHost;
  private advancedExpanded = false;

  constructor(app: App, plugin: TeamCorePluginHost) {
    super(app, plugin);
    this.teamCorePlugin = plugin;
  }

  private get teamPlugin(): TeamCorePluginHost { return this.teamCorePlugin; }

  getSettingDefinitions(): SettingDefinitionItem[] {
    const groups: SettingDefinitionItem[] = [
      this.group("个人身份与快速配置", [
        this.textDefinition("个人 username", "gitUsername", false),
        this.textDefinition("团队密码", "gitPassword", true),
        this.remoteConfigDefinition(),
        this.transferDefinition(),
        this.cloneRemoteDefinition()
      ]),
      this.group("同步与日常操作", [
        this.syncQuickActionsDefinition(),
        this.toggleDefinition("启用自动同步", "autoSync", "开启后停笔一会儿会自动同步；关闭后需要你手动点右下角状态栏才会同步。"),
        this.autoSyncIdleDefinition(),
        this.toggleDefinition("按需下载附件", "lazyAttachments", "默认开启。平时同步不会一次性下载所有历史大图，只有你点开带图笔记时才会自动加载，打开速度更快、更省空间。"),
        this.downloadAllAttachmentsDefinition()
      ]),
      this.group("编辑与视图", [this.spacingDefinition()]),
      this.group("阅读听书", this.ttsDefinitions()),
      this.group("团队视图", [this.teamViewsDefinition()]),
      ...(Platform.isDesktopApp && Platform.isWin ? [this.group("本机 PDF / EPUB 临时阅读",[{
        name:"Windows 文件管理器右键菜单（.pdf / .epub）",aliases:["PDF","EPUB","临时阅读"],render:setting=>this.pdfMenu(setting)
      }])] : []),
      this.group("灵感收件箱", this.inboxTargetDefinitions()),
      this.group("私人笔记多端同步", this.privateSyncDefinitions()),
      ...(desktopTools(Platform) ? [this.group("AI 协作与本地接口", this.aiBridgeDefinitions())] : []),
      this.group("诊断与排错", [this.diagnosticsDefinition()]),
      this.group("高级设置", [this.advancedToggleDefinition()])
    ];
    if (this.advancedExpanded) {
      groups.push(
        this.group("Git 连接配置（团队同步）", [
          this.textDefinition("Git 远端 URL", "gitUrl", false)
        ]),
        this.group("公共附件存储（团队同步）", this.attachmentStorageDefinitions()),
        this.group("团队公共管理（影响全员）", [
          this.sharedPluginsDefinition(),
          this.authorDisplayMappingsDefinition(),
          this.agentsRulesDefinition(),
          this.remoteConfigPushDefinition()
        ]),
        this.group("危险操作与仓库重置", [
          this.remoteOverwriteDefinition(),
          this.initializeRemoteDefinition(),
          this.clearRemoteDefinition()
        ], "team-core-danger-group")
      );
    }
    return groups;
  }

  display(): void {
    this.renderLegacySettings();
  }

  private renderLegacySettings(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass("team-core-settings");
    new Setting(containerEl).setName("个人身份与快速配置").setHeading();
    this.addTextControl(new Setting(containerEl).setName("个人 username"), "gitUsername", false);
    this.addTextControl(new Setting(containerEl).setName("团队密码"), "gitPassword", true);
    this.addRemoteConfigControl(new Setting(containerEl).setName("服务器加密配置"));
    this.addTransferControl(new Setting(containerEl).setName("配置字符串"));
    this.addCloneRemoteAction(new Setting(containerEl).setName("从远端知识库导入").setDesc(cloneDescription));
    new Setting(containerEl).setName("同步与日常操作").setHeading();
    this.addSyncQuickActions(new Setting(containerEl).setName("快捷同步操作").setDesc("手动同步团队笔记、立刻拉取灵感收件箱，或打开冲突处理界面。"));
    this.addToggleControl(new Setting(containerEl).setName("启用自动同步").setDesc("开启后停笔一会儿会自动同步；关闭后需要你手动点右下角状态栏才会同步。"), "autoSync");
    this.addAutoSyncIdleControl(new Setting(containerEl));
    this.addToggleControl(new Setting(containerEl).setName("按需下载附件").setDesc("默认开启。平时同步不会一次性下载所有历史大图，只有你点开带图笔记时才会自动加载，打开速度更快、更省空间。"), "lazyAttachments");
    this.addDownloadAllAttachmentsAction(new Setting(containerEl).setName("下载全部远端附件").setDesc("日常阅读建议按需下载。需要离线使用整个知识库时，请在空闲时下载全部公共附件。"));
    new Setting(containerEl).setName("编辑与视图").setHeading();
    const spacing = this.spacingDefinition();
    spacing.render(new Setting(containerEl).setName(spacing.name).setDesc(spacing.desc));
    new Setting(containerEl).setName("阅读听书").setHeading();
    this.renderTtsSettings(containerEl);
    new Setting(containerEl).setName("团队视图").setHeading();
    this.addTeamViewsActions(new Setting(containerEl).setName("打开团队视图").setDesc(this.teamViewsDescription()));
    if (Platform.isDesktopApp && Platform.isWin) this.pdfMenu(new Setting(containerEl).setName("Windows 文件管理器右键菜单（.pdf / .epub）"));
    this.renderInboxTargetSettings(containerEl);
    this.renderPrivateSyncSettings(containerEl);
    if (desktopTools(Platform)) this.renderAiBridgeSettings(containerEl);
    new Setting(containerEl).setName("诊断与排错").setHeading();
    this.addDiagnosticsActions(new Setting(containerEl).setName("诊断日志").setDesc(diagnosticsDescription));
    new Setting(containerEl).setName("高级设置").setHeading();
    this.addAdvancedToggleControl(new Setting(containerEl).setName("团队底层配置与维护").setDesc("包含由团队统一同步的 Git / 附件存储配置、全员生效的公共管理项以及仓库重置等危险操作；普通成员日常无需修改。"));
    if (this.advancedExpanded) {
      new Setting(containerEl).setName("Git 连接配置（团队同步）").setHeading();
      this.addTextControl(new Setting(containerEl).setName("Git 远端 URL"), "gitUrl", false);
      new Setting(containerEl).setName("公共附件存储（团队同步）").setHeading();
      this.addAttachmentProviderControl(new Setting(containerEl).setName("存储方式").setDesc("团队笔记里的图片和附件会存在这里。如果要换存储位置，记得通知大家一起同步新配置。"));
      if (this.teamPlugin.teamCoreSettings.attachmentStorageProvider === "webdav") {
        this.addTextControl(new Setting(containerEl).setName("WebDAV 地址").setDesc("填写团队共享的 WebDAV 目录地址，插件会自动在里面建好附件文件夹。"), "attachmentWebdavUrl", false);
        this.addTextControl(new Setting(containerEl).setName("WebDAV 用户名"), "attachmentWebdavUsername", false);
        this.addTextControl(new Setting(containerEl).setName("WebDAV 密码"), "attachmentWebdavPassword", true);
      } else {
        for (const [name, key, secret] of [["Endpoint", "s3Endpoint", false], ["Region", "s3Region", false], ["Bucket / Space", "s3Bucket", false], ["Prefix", "s3Prefix", false], ["Access Key", "s3AccessKey", true], ["Secret Key", "s3SecretKey", true]] as const) this.addTextControl(new Setting(containerEl).setName(name), key, secret);
      }
      this.addAttachmentMigrationAction(new Setting(containerEl).setName("迁移已有附件到当前存储").setDesc("换了新的图片/附件存储后点这里，把以前的图片全部搬过去（不会删旧数据，也不改文章）。"));
      this.addNormalizeAttachmentsAction(new Setting(containerEl).setName("规范化全部附件").setDesc("批量整理所有公共图片的名称和链接，只在初次迁移或图片乱了时点一下就行，平时不用点。"));
      new Setting(containerEl).setName("团队公共管理（影响全员）").setHeading();
      this.addSharedPluginsEntry(new Setting(containerEl).setName("公共插件管理"));
      this.addAuthorDisplayMappingsEntry(new Setting(containerEl).setName("Git 作者显示名称"));
      this.addAgentsRulesEntry(new Setting(containerEl).setName("Agent 公共规范").setDesc(`编辑团队共用的 AI 写作与协作要求（保存在 ${AGENTS_RULES_PATH}），会自动同步给所有成员。`));
      this.addRemoteConfigPushControl(new Setting(containerEl).setName("推送团队加密配置到服务器"));
      const dangerHeading = new Setting(containerEl).setName("危险操作与仓库重置").setHeading();
      dangerHeading.settingEl.addClass("team-core-danger-heading");
      this.addRemoteOverwriteEntry(new Setting(containerEl).setName("重置本地并重新同步"));
      this.addInitializeRemoteAction(new Setting(containerEl).setName("初始化并同步当前知识库").setDesc("仅限管理员建新团队库时用；普通成员请点上面的「从远端知识库导入」。"));
      this.addClearRemoteAction(new Setting(containerEl).setName("测试：清空远端 Git 与公共附件").setDesc("仅用于测试环境，会彻底清空云端测试数据（有二次确认）。正式团队知识库千万别点！"));
    }
    this.compactSettingDescriptions(containerEl);
  }

  private compactSettingDescriptions(container: HTMLElement): void {
    const items = container.querySelectorAll<HTMLElement>(".setting-item:not(.setting-item-heading)");
    items.forEach((item) => this.compactSingleSetting(item));
  }

  private compactSingleSetting(item: HTMLElement, fallbackDesc = ""): void {
    const nameEl = item.querySelector<HTMLElement>(".setting-item-name");
    const descEl = item.querySelector<HTMLElement>(".setting-item-description");
    if (!nameEl || !descEl) return;
    if (nameEl.querySelector(".team-core-setting-info-icon")) return;
    const text = (descEl.textContent?.trim() || fallbackDesc.trim());
    if (!text) return;

    const iconEl = nameEl.createSpan({ cls: "team-core-setting-info-icon" });
    iconEl.setAttr("tabindex", "0");
    iconEl.setAttr("role", "button");
    iconEl.setAttr("aria-label", text);
    setIcon(iconEl, "info");
    setTooltip(iconEl, text, { placement: "top" });
    iconEl.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      new Notice(text, 6000);
    });

    const liveMatch = /^运行中：127\.0\.0\.1:\d+/.exec(text);
    if (liveMatch) {
      descEl.setText(liveMatch[0]);
      descEl.addClass("team-core-setting-live-status");
      descEl.removeClass("team-core-desc-hidden");
    } else {
      descEl.setText("");
      descEl.addClass("team-core-desc-hidden");
    }
  }

  private wrapCompactDefinition(item: SettingDefinition): SettingDefinition {
    if (!("render" in item) || typeof item.render !== "function") return item;
    const originalDesc = typeof item.desc === "string" ? item.desc.trim() : "";
    const originalRender = item.render;
    const aliases = originalDesc ? [...(item.aliases ?? []), originalDesc] : item.aliases;
    return {
      ...item,
      desc: undefined,
      aliases,
      render: (setting, index) => {
        originalRender(setting, index);
        this.compactSingleSetting(setting.settingEl, originalDesc);
      }
    };
  }

  private group(heading: string, items: SettingDefinition[], extraCls?: string): SettingDefinitionItem {
    return {
      type: "group",
      heading,
      cls: extraCls ? `team-core-settings ${extraCls}` : "team-core-settings",
      items: items.map((item) => this.wrapCompactDefinition(item))
    };
  }

  private advancedToggleDefinition(): SettingDefinition {
    return {
      name: "团队底层配置与维护",
      desc: "包含由团队统一同步的 Git / 附件存储配置、全员生效的公共管理项以及仓库重置等危险操作；普通成员日常无需修改。",
      aliases: ["高级设置", "Git", "S3", "WebDAV", "公共插件", "重置", "危险操作"],
      render: (setting) => this.addAdvancedToggleControl(setting)
    };
  }

  private addAdvancedToggleControl(setting: Setting): void {
    setting.settingEl.addClass("team-core-advanced-toggle-row");
    setting.addButton((button) => {
      button.setIcon(this.advancedExpanded ? "chevron-up" : "chevron-down");
      button.buttonEl.appendText(this.advancedExpanded ? "收起高级设置" : "展开高级设置");
      button.onClick(() => {
        this.advancedExpanded = !this.advancedExpanded;
        this.refreshSettings();
      });
    });
  }

  private textDefinition(name: string, key: TextSettingKey, secret: boolean): SettingDefinition {
    return { name, aliases: [String(key)], render: (setting) => this.addTextControl(setting, key, secret) };
  }

  private autoSyncIdleDefinition(): SettingDefinition {
    return {
      name: "无操作后同步",
      desc: "开启自动同步后，停笔超过设定秒数就会自动同步一次；手动点同步不用等。",
      aliases: ["自动同步窗口", "无操作", "秒后同步"],
      render: (setting) => this.addAutoSyncIdleControl(setting)
    };
  }

  private toggleDefinition(name: string, key: "autoSync" | "lazyAttachments", desc: string): SettingDefinition {
    return {
      name,
      desc,
      aliases: [String(key)],
      render: (setting) => this.addToggleControl(setting, key)
    };
  }

  private remoteOverwriteDefinition(): SettingDefinition {
    return {
      name: "重置本地并重新同步",
      desc: resetDescription,
      aliases: ["清空本地", "覆盖导入", "强制导入", "重新同步整个仓库"],
      render: (setting) => this.addRemoteOverwriteEntry(setting)
    };
  }

  private attachmentStorageDefinitions(): SettingDefinition[] {
    const definitions: SettingDefinition[] = [{
      name: "存储方式",
      desc: "团队笔记里的图片和附件会存在这里。如果要换存储位置，记得通知大家一起同步新配置。",
      render: (setting) => this.addAttachmentProviderControl(setting)
    }];
    if (this.teamPlugin.teamCoreSettings.attachmentStorageProvider === "webdav") {
      definitions.push(
        { name: "WebDAV 地址", desc: "填写团队共享的 WebDAV 目录地址，插件会自动在里面建好附件文件夹。", render: (setting) => this.addTextControl(setting, "attachmentWebdavUrl", false) },
        { name: "WebDAV 用户名", render: (setting) => this.addTextControl(setting, "attachmentWebdavUsername", false) },
        { name: "WebDAV 密码", render: (setting) => this.addTextControl(setting, "attachmentWebdavPassword", true) }
      );
    } else {
      for (const [name, key, secret] of [["Endpoint", "s3Endpoint", false], ["Region", "s3Region", false], ["Bucket / Space", "s3Bucket", false], ["Prefix", "s3Prefix", false], ["Access Key", "s3AccessKey", true], ["Secret Key", "s3SecretKey", true]] as const) {
        definitions.push({ name, render: (setting) => this.addTextControl(setting, key, secret) });
      }
    }
    definitions.push({
      name: "迁移已有附件到当前存储",
      desc: "换了新的图片/附件存储后点这里，把以前的图片全部搬过去（不会删旧数据，也不改文章）。",
      render: (setting) => this.addAttachmentMigrationAction(setting)
    });
    definitions.push({
      name: "规范化全部附件",
      desc: "批量整理所有公共图片的名称和链接，只在初次迁移或图片乱了时点一下就行，平时不用点。",
      aliases: ["规范化附件", "整理附件"],
      render: (setting) => this.addNormalizeAttachmentsAction(setting)
    });
    return definitions;
  }

  private addNormalizeAttachmentsAction(setting: Setting): void {
    setting.addButton((button) => {
      button.setIcon("wand-2").setTooltip("规范化全部附件");
      button.buttonEl.appendText("规范化附件");
      button.onClick(async () => {
        button.setDisabled(true);
        try { await this.teamPlugin.normalizeAllAttachments(); }
        finally { button.setDisabled(false); }
      });
    });
  }

  private syncQuickActionsDefinition(): SettingDefinition {
    return {
      name: "快捷同步操作",
      desc: "手动同步团队笔记、立刻拉取灵感收件箱，或打开冲突处理界面。",
      aliases: ["立即同步", "拉取灵感收件箱", "解决同步冲突"],
      render: (setting) => this.addSyncQuickActions(setting)
    };
  }

  private addSyncQuickActions(setting: Setting): void {
    setting.addButton((button) => {
      button.setButtonText("立即同步").onClick(() => void this.teamPlugin.handleSyncAction());
    });
    setting.addButton((button) => {
      button.setButtonText("拉取收件箱").onClick(() => void this.teamPlugin.pullQqInbox(true));
    });
    setting.addButton((button) => {
      button.setButtonText("解决冲突").onClick(() => void this.teamPlugin.openConflictEditor());
    });
  }

  private downloadAllAttachmentsDefinition(): SettingDefinition {
    return {
      name: "下载全部远端附件",
      desc: "日常阅读建议按需下载。需要离线使用整个知识库时，请在空闲时下载全部公共附件。",
      aliases: ["离线附件", "缓存附件"],
      render: (setting) => this.addDownloadAllAttachmentsAction(setting)
    };
  }

  private addDownloadAllAttachmentsAction(setting: Setting): void {
    setting.addButton((button) => {
      button.setIcon("download").setTooltip("下载全部远端附件");
      button.buttonEl.appendText("下载全部附件");
      button.onClick(async () => {
        button.setDisabled(true);
        try { await this.teamPlugin.downloadAllRemoteAttachments(); }
        finally { button.setDisabled(false); }
      });
    });
  }

  private cloneRemoteDefinition(): SettingDefinition {
    return {
      name: "从远端知识库导入",
      desc: cloneDescription,
      aliases: ["克隆远端", "首次导入"],
      render: (setting) => this.addCloneRemoteAction(setting)
    };
  }

  private addCloneRemoteAction(setting: Setting): void {
    setting.addButton((button) => {
      button.setIcon("folder-down").setTooltip("从远端知识库导入");
      button.buttonEl.appendText("导入远端");
      button.onClick(() => void this.teamPlugin.confirmClone());
    });
  }

  private spacingDefinition() {
    const labels = { default: "默认", comfortable: "舒适", relaxed: "宽松" };
    return {
      name: "正文段间距",
      desc: "仅影响本机的笔记编辑和阅读视图。选择「默认」可恢复主题原有间距。",
      aliases: ["段落间距", "排版", "Typora", "编辑器", "editorParagraphSpacing"],
      render: (setting: Setting) => {
        setting.settingEl.addClass("tc-spacing-setting");
        const settings = this.teamPlugin.teamCoreSettings;
        segments(setting.controlEl, labels, settings.editorParagraphSpacing, value => {
          settings.editorParagraphSpacing = value;
          void this.teamPlugin.saveSettings().catch(error => new Notice(`保存设置失败：${String(error)}`));
        });
      }
    } satisfies SettingDefinition;
  }

  private renderTtsSettings(containerEl: HTMLElement): void {
    this.addTtsEndpointControl(new Setting(containerEl)
      .setName("自定义语音接口地址")
      .setDesc("可选。支持 OpenAI 兼容语音合成接口（如本地部署或第三方服务）。留空时默认使用已连接的团队伴生语音服务；未配置团队服务器时自动回退为系统语音。"));
    this.addTtsApiKeyControl(new Setting(containerEl)
      .setName("语音接口密钥")
      .setDesc("可选。连接需要密钥鉴权的第三方语音接口时填写；留空时不发送鉴权头。"));
    this.addTtsModelControl(new Setting(containerEl)
      .setName("语音模型名称")
      .setDesc("可选。仅部分自定义语音接口需要指定模型名称，留空时不传递。"));
  }

  private addTtsEndpointControl(setting: Setting): void {
    setting.addText((component) => {
      component.setPlaceholder("留空则自动使用默认语音服务");
      component.setValue(this.teamPlugin.teamCoreSettings.ttsEndpoint);
      component.onChange(async (value) => {
        this.teamPlugin.teamCoreSettings.ttsEndpoint = value.trim();
        await this.teamPlugin.saveSettings();
      });
    });
  }

  private addTtsApiKeyControl(setting: Setting): void {
    setting.addText((component) => {
      component.setPlaceholder("可选");
      component.inputEl.type = "password";
      component.setValue(this.teamPlugin.teamCoreSettings.ttsApiKey);
      component.onChange(async (value) => {
        this.teamPlugin.teamCoreSettings.ttsApiKey = value.trim();
        await this.teamPlugin.saveSettings();
      });
    });
  }

  private addTtsModelControl(setting: Setting): void {
    setting.addText((component) => {
      component.setPlaceholder("可选，例如 tts-1");
      component.setValue(this.teamPlugin.teamCoreSettings.ttsModel);
      component.onChange(async (value) => {
        this.teamPlugin.teamCoreSettings.ttsModel = value.trim();
        await this.teamPlugin.saveSettings();
      });
    });
  }

  private ttsDefinitions(): SettingDefinition[] {
    return [
      {
        name: "自定义语音接口地址",
        desc: "可选。支持 OpenAI 兼容语音合成接口（如本地部署或第三方服务）。留空时默认使用已连接的团队伴生语音服务；未配置团队服务器时自动回退为系统语音。",
        aliases: ["听书", "语音", "朗读", "TTS", "ttsEndpoint"],
        render: (setting) => this.addTtsEndpointControl(setting)
      },
      {
        name: "语音接口密钥",
        desc: "可选。连接需要密钥鉴权的第三方语音接口时填写；留空时不发送鉴权头。",
        aliases: ["听书", "TTS", "API Key", "ttsApiKey"],
        render: (setting) => this.addTtsApiKeyControl(setting)
      },
      {
        name: "语音模型名称",
        desc: "可选。仅部分自定义语音接口需要指定模型名称，留空时不传递。",
        aliases: ["听书", "TTS", "模型", "ttsModel"],
        render: (setting) => this.addTtsModelControl(setting)
      }
    ];
  }

  private teamViewsDefinition(): SettingDefinition {
    return {
      name: "打开团队视图",
      desc: this.teamViewsDescription(),
      aliases: [...(desktopTools(Platform) ? ["知识库导图", "思维导图"] : []), "团队看板", "本地修改", "提交历史"],
      render: (setting) => this.addTeamViewsActions(setting)
    };
  }

  private teamViewsDescription(): string {
    return desktopTools(Platform) ? "快速打开知识库导图、团队看板、本机未同步改动或历史提交记录。" : "快速打开看板、团队看板、本机未同步改动或历史提交记录。";
  }

  private addTeamViewsActions(setting: Setting): void {
    setting.addButton((button) => {
      button.setButtonText("看板").onClick(() => void this.teamPlugin.openKanban());
    });
    if (desktopTools(Platform)) setting.addButton((button) => {
      button.setButtonText("知识库导图").onClick(() => void this.teamPlugin.openMindmap());
      const icon = button.buttonEl.createSpan({ cls: "text-icon" });
      setIcon(icon, MINDMAP_ICON);
      button.buttonEl.prepend(icon);
    });
    setting.addButton((button) => {
      button.setButtonText("团队看板").onClick(() => void this.teamPlugin.openDashboard());
    });
    setting.addButton((button) => {
      button.setButtonText("本地修改").onClick(() => void this.teamPlugin.openLocalChanges());
    });
    setting.addButton((button) => {
      button.setButtonText("提交历史").onClick(() => void this.teamPlugin.openCommitHistory());
    });
  }

  private diagnosticsDefinition(): SettingDefinition {
    return {
      name: "诊断日志",
      desc: diagnosticsDescription,
      aliases: ["导出诊断日志", "复制诊断信息", "排错"],
      render: (setting) => this.addDiagnosticsActions(setting)
    };
  }

  private initializeRemoteDefinition(): SettingDefinition {
    return {
      name: "初始化并同步当前知识库",
      desc: "仅限管理员建新团队库时用；普通成员请点上面的「从远端知识库导入」。",
      aliases: ["初始化远端", "管理员建库"],
      render: (setting) => this.addInitializeRemoteAction(setting)
    };
  }

  private clearRemoteDefinition(): SettingDefinition {
    return {
      name: "测试：清空远端 Git 与公共附件",
      desc: "仅用于测试环境，会彻底清空云端测试数据（有二次确认）。正式团队知识库千万别点！",
      aliases: ["清空远端", "测试清空"],
      render: (setting) => this.addClearRemoteAction(setting)
    };
  }

  private addDiagnosticsActions(setting: Setting): void {
    setting.addButton((button) => {
      button.setButtonText("导出诊断日志").onClick(() => void this.teamPlugin.exportDiagnosticsFile());
    });
    setting.addButton((button) => {
      button.setButtonText("复制诊断信息").onClick(() => void this.teamPlugin.copyDiagnostics());
    });
  }

  private addInitializeRemoteAction(setting: Setting): void {
    setting.addButton((button) => {
      button.setButtonText("初始化远端");
      button.buttonEl.addClass("team-core-destructive-button");
      button.onClick(() => void this.teamPlugin.confirmInitialize());
    });
  }

  private addClearRemoteAction(setting: Setting): void {
    setting.addButton((button) => {
      button.setButtonText("清空远端测试数据");
      button.buttonEl.addClass("team-core-destructive-button");
      button.onClick(() => void this.teamPlugin.confirmClearRemote());
    });
  }

  private addAttachmentMigrationAction(setting: Setting): void {
    setting.addButton((button) => {
      button.setIcon("hard-drive-upload").setTooltip("迁移已有附件到当前存储");
      button.buttonEl.appendText("迁移附件");
      button.onClick(async () => {
        button.setDisabled(true);
        try { await this.teamPlugin.migratePublicAttachments(); }
        finally { button.setDisabled(false); }
      });
    });
  }

  private addRemoteOverwriteEntry(setting: Setting): void {
    setting.setDesc(resetDescription);
    setting.addButton((button) => {
      button.setIcon("refresh-cw").setTooltip("重置本地并重新同步");
      button.buttonEl.appendText("清空并重新同步");
      button.buttonEl.addClass("team-core-destructive-button");
      button.onClick(() => void this.teamPlugin.confirmRemoteOverwrite());
    });
  }

  private sharedPluginsDefinition(): SettingDefinition {
    return {
      name: "公共插件管理",
      desc: "管理全队统一同步的常用插件。修改会影响所有成员，调整前请先在群里说一声。",
      aliases: ["团队插件", "共享插件", "插件同步", "gitignore"],
      render: (setting) => this.addSharedPluginsEntry(setting)
    };
  }

  private authorDisplayMappingsDefinition(): SettingDefinition {
    return {
      name: "Git 作者显示名称",
      desc: "把英文拼音用户名显示成中文名字（比如 wangxiaoming → 王小明），只改显示，不影响历史记录。",
      aliases: ["作者映射", "用户名映射", "中文作者", "Git 作者"],
      render: (setting) => this.addAuthorDisplayMappingsEntry(setting)
    };
  }

  private transferDefinition(): SettingDefinition {
    return {
      name: "配置字符串",
      aliases: ["导入配置", "导出配置"],
      render: (setting) => this.addTransferControl(setting)
    };
  }

  private inboxTargetDefinitions(): SettingDefinition[] {
    return [
      {
        name: "灵感目标笔记",
        desc: `选择收到的灵感写入「${PRIVATE_FOLDER}/」里的哪篇笔记（支持普通笔记和看板插件文件，自动识别格式）。`,
        aliases: ["灵感收件箱", "看板", "inboxTargetNotePath"],
        render: (setting) => this.addInboxTargetNoteControl(setting)
      },
      {
        name: "插入位置（看板列 / 标题）",
        desc: "选完目标笔记后会自动扫描里面的看板列或标题；看板会自动按卡片格式插入对应列，普通笔记可插到指定标题下或文末。",
        aliases: ["看板列", "目标标题", "inboxTargetSection"],
        render: (setting) => this.addInboxTargetSectionControl(setting)
      },
      {
        name: "反馈插入位置（管理员）",
        desc: "成员通过机器人发送「/反馈 内容」时，自动插入到管理员目标笔记的指定看板列或标题（留空则与上方灵感插入位置相同）。",
        aliases: ["功能反馈", "用户反馈", "反馈列", "inboxFeedbackSection"],
        render: (setting) => this.addInboxFeedbackSectionControl(setting)
      }
    ];
  }

  private renderInboxTargetSettings(container: HTMLElement): void {
    new Setting(container).setName("灵感收件箱").setHeading();
    this.addInboxTargetNoteControl(
      new Setting(container)
        .setName("灵感目标笔记")
        .setDesc(`选择收到的灵感写入「${PRIVATE_FOLDER}/」里的哪篇笔记（支持普通笔记和看板插件文件，自动识别格式）。`)
    );
    this.addInboxTargetSectionControl(
      new Setting(container)
        .setName("插入位置（看板列 / 标题）")
        .setDesc("选完目标笔记后会自动扫描里面的看板列或标题；看板会自动按卡片格式插入对应列，普通笔记可插到指定标题下或文末。")
    );
    this.addInboxFeedbackSectionControl(
      new Setting(container)
        .setName("反馈插入位置（管理员）")
        .setDesc("成员通过机器人发送「/反馈 内容」时，自动插入到管理员目标笔记的指定看板列或标题（留空则与上方灵感插入位置相同）。")
    );
  }

  private listPrivateMarkdownCandidates(currentPath: string): string[] {
    const paths = new Set<string>([DEFAULT_INBOX_NOTE_PATH, resolveInboxTargetPath(currentPath)]);
    for (const file of this.app.vault.getMarkdownFiles()) {
      if (isPrivatePath(file.path)) paths.add(file.path);
    }
    return [...paths].sort((a, b) => a.localeCompare(b, "zh-CN"));
  }

  private addInboxTargetNoteControl(setting: Setting): void {
    const currentPath = resolveInboxTargetPath(this.teamPlugin.teamCoreSettings.inboxTargetNotePath);
    const toDisplay = (path: string) => (path.startsWith(`${PRIVATE_FOLDER}/`) ? path.slice(PRIVATE_FOLDER.length + 1).replace(/\.md$/i, "") : path);

    const applyTargetPath = (rawValue: string) => {
      void (async () => {
        const trimmed = rawValue.trim();
        const withFolder = trimmed && !trimmed.startsWith(`${PRIVATE_FOLDER}/`)
          ? `${PRIVATE_FOLDER}/${trimmed}`
          : trimmed;
        const nextPath = resolveInboxTargetPath(withFolder);
        let section = this.teamPlugin.teamCoreSettings.inboxTargetSection;
        const file = this.app.vault.getAbstractFileByPath(nextPath);
        if (file instanceof TFile) {
          const content = await this.app.vault.cachedRead(file);
          const scan = extractNoteSections(content);
          if (scan.isKanban) {
            const preferred = scan.sections.includes("灵感") ? "灵感" : (scan.sections[0] ?? "");
            if (nextPath !== currentPath || !section) section = preferred;
          } else if (!scan.sections.includes(section)) {
            section = "";
          }
        } else {
          section = "";
        }
        await this.teamPlugin.refreshInboxRoute(true,{inboxTargetNotePath:nextPath,inboxTargetSection:section});
        this.refreshSettings();
      })().catch((error: unknown) => new Notice(String(error)));
    };

    setting.addText((text) => {
      text.setPlaceholder("输入关键词筛选私人笔记…");
      text.setValue(toDisplay(currentPath));
      new PrivateNotePathSuggest(
        this.app,
        text.inputEl,
        () => this.listPrivateMarkdownCandidates(this.teamPlugin.teamCoreSettings.inboxTargetNotePath),
        (pickedPath) => applyTargetPath(pickedPath)
      );
      text.inputEl.addEventListener("change", () => applyTargetPath(text.inputEl.value));
    });
  }

  private addInboxTargetSectionControl(setting: Setting): void {
    const targetPath = resolveInboxTargetPath(this.teamPlugin.teamCoreSettings.inboxTargetNotePath);
    const savedSection = this.teamPlugin.teamCoreSettings.inboxTargetSection.trim();
    const selectEl = setting.controlEl.createEl("select", { cls: "dropdown" });
    const populate = (isKanban: boolean, sections: string[]) => {
      selectEl.empty();
      if (isKanban) {
        if (!sections.length) {
          const opt = selectEl.createEl("option", { value: "灵感", text: "看板列：灵感（自动创建）" });
          opt.selected = true;
        } else {
          for (const col of sections) {
            selectEl.createEl("option", { value: col, text: `看板列：${col}` });
          }
          if (savedSection && !sections.includes(savedSection)) {
            selectEl.createEl("option", { value: savedSection, text: `看板列：${savedSection}（将自动创建）` });
          }
          const initial = savedSection
            ? savedSection
            : (sections.includes("灵感") ? "灵感" : sections[0]);
          selectEl.value = initial;
        }
      } else {
        selectEl.createEl("option", { value: "", text: "笔记末尾（默认）" });
        for (const heading of sections) {
          selectEl.createEl("option", { value: heading, text: `标题：${heading}` });
        }
        if (savedSection && !sections.includes(savedSection)) {
          selectEl.createEl("option", { value: savedSection, text: `标题：${savedSection}` });
        }
        selectEl.value = savedSection;
      }
    };

    populate(false, []);
    const file = this.app.vault.getAbstractFileByPath(targetPath);
    if (file instanceof TFile) {
      void this.app.vault.cachedRead(file).then((content) => {
        const scan = extractNoteSections(content);
        populate(scan.isKanban, scan.sections);
      });
    }

    selectEl.addEventListener("change", () => {
      void this.teamPlugin.refreshInboxRoute(true,{inboxTargetSection:selectEl.value}).catch((error: unknown) => new Notice(String(error)));
    });
  }

  private addInboxFeedbackSectionControl(setting: Setting): void {
    const targetPath = resolveInboxTargetPath(this.teamPlugin.teamCoreSettings.inboxTargetNotePath);
    const savedSection = (this.teamPlugin.teamCoreSettings.inboxFeedbackSection ?? "").trim();
    const selectEl = setting.controlEl.createEl("select", { cls: "dropdown" });
    const populate = (isKanban: boolean, sections: string[]) => {
      selectEl.empty();
      selectEl.createEl("option", { value: "", text: "跟随灵感插入位置（默认）" });
      for (const sec of sections) {
        selectEl.createEl("option", { value: sec, text: isKanban ? `看板列：${sec}` : `标题：${sec}` });
      }
      if (savedSection && !sections.includes(savedSection)) {
        selectEl.createEl("option", {
          value: savedSection,
          text: isKanban ? `看板列：${savedSection}（将自动创建）` : `标题：${savedSection}`
        });
      }
      selectEl.value = savedSection;
    };

    populate(false, []);
    const file = this.app.vault.getAbstractFileByPath(targetPath);
    if (file instanceof TFile) {
      void this.app.vault.cachedRead(file).then((content) => {
        const scan = extractNoteSections(content);
        populate(scan.isKanban, scan.sections);
      });
    }

    selectEl.addEventListener("change", () => {
      void this.teamPlugin.refreshInboxRoute(true,{inboxFeedbackSection:selectEl.value}).catch((error: unknown) => new Notice(String(error)));
    });
  }

  private privateSyncDefinitions(): SettingDefinition[] {
    const definitions: SettingDefinition[] = [{
      name: "启用私人笔记多端同步",
      desc: "用你自己的网盘在多台设备间同步「私人笔记/」，和团队知识库完全隔开，队友看不到。",
      aliases: ["私人同步", "WebDAV", "私人 S3"],
      render: (setting) => this.addPrivateToggle(setting)
    }];
    if (!this.teamPlugin.teamCoreSettings.privateSyncEnabled) return definitions;
    definitions.push({
      name: "随公共知识库一并同步",
      desc: followDescription,
      render: (setting) => this.addPrivateFollowToggle(setting)
    });
    definitions.push({ name: "同步方式", render: (setting) => this.addPrivateProviderControl(setting) });
    if (this.teamPlugin.teamCoreSettings.privateSyncProvider === "webdav") {
      definitions.push(
        { name: "WebDAV 地址", render: (setting) => this.addPrivateTextControl(setting, "privateWebdavUrl", false) },
        { name: "WebDAV 用户名", render: (setting) => this.addPrivateTextControl(setting, "privateWebdavUsername", false) },
        { name: "WebDAV 密码", render: (setting) => this.addPrivateTextControl(setting, "privateWebdavPassword", true) }
      );
    } else {
      for (const key of ["privateS3Endpoint", "privateS3Region", "privateS3Bucket", "privateS3Prefix", "privateS3AccessKey", "privateS3SecretKey"] as const) {
        definitions.push({ name: this.privateS3Name(key), render: (setting) => this.addPrivateTextControl(setting, key, key === "privateS3AccessKey" || key === "privateS3SecretKey") });
      }
    }
    definitions.push(this.privateTransferDefinition());
    definitions.push({
      name: "立即同步私人笔记",
      desc: "只同步「私人笔记/」，不会动团队公共笔记。",
      render: (setting) => this.addPrivateSyncAction(setting)
    });
    definitions.push({
      name: "从远端导入私人笔记",
      desc: privateImportDescription,
      render: (setting) => this.addPrivatePullAction(setting)
    });
    definitions.push({
      name: "重置私人笔记并重新同步",
      desc: "先在本机备份未同步文件，再从个人网盘恢复私人笔记（不影响云端）。",
      render: (setting) => this.addPrivateOverwriteAction(setting)
    });
    return definitions;
  }

  private renderPrivateSyncSettings(container: HTMLElement): void {
    new Setting(container).setName("私人笔记多端同步").setHeading();
    const toggle = new Setting(container).setName("启用私人笔记多端同步").setDesc("用你自己的网盘在多台设备间同步「私人笔记/」，和团队知识库完全隔开，队友看不到。");
    this.addPrivateToggle(toggle);
    if (!this.teamPlugin.teamCoreSettings.privateSyncEnabled) return;
    this.addPrivateFollowToggle(new Setting(container).setName("随公共知识库一并同步").setDesc(followDescription));
    const provider = new Setting(container).setName("同步方式").setDesc("选择用哪家网盘同步「私人笔记/」。切换方式不会删除任何已有笔记。");
    this.addPrivateProviderControl(provider);
    if (this.teamPlugin.teamCoreSettings.privateSyncProvider === "webdav") {
      this.addPrivateTextControl(new Setting(container).setName("WebDAV 地址").setDesc("填写你自己的 WebDAV 目录地址（如坚果云、nextcloud），插件会自动建好私人同步文件夹。"), "privateWebdavUrl", false);
      this.addPrivateTextControl(new Setting(container).setName("WebDAV 用户名"), "privateWebdavUsername", false);
      this.addPrivateTextControl(new Setting(container).setName("WebDAV 密码"), "privateWebdavPassword", true);
    } else {
      for (const key of ["privateS3Endpoint", "privateS3Region", "privateS3Bucket", "privateS3Prefix", "privateS3AccessKey", "privateS3SecretKey"] as const) {
        this.addPrivateTextControl(new Setting(container).setName(this.privateS3Name(key)), key, key === "privateS3AccessKey" || key === "privateS3SecretKey");
      }
    }
    this.addPrivateTransferControl(new Setting(container).setName("私人笔记配置字符串"));
    this.addPrivateSyncAction(new Setting(container).setName("立即同步私人笔记").setDesc("只同步「私人笔记/」，不会动团队公共笔记。"));
    this.addPrivatePullAction(new Setting(container).setName("从远端导入私人笔记").setDesc(privateImportDescription));
    this.addPrivateOverwriteAction(new Setting(container).setName("重置私人笔记并重新同步").setDesc("先在本机备份未同步文件，再从个人网盘恢复私人笔记（不影响云端）。"));
  }

  private privateTransferDefinition(): SettingDefinition {
    return { name: "私人笔记配置字符串", desc: privateTransferDescription, render: (setting) => this.addPrivateTransferControl(setting) };
  }

  private aiBridgeStatusDescription(): string {
    const info = this.teamPlugin.getAiBridgeRuntimeInfo();
    if (info.running && info.port) {
      return `运行中：127.0.0.1:${info.port}（仅本机回环访问，鉴权令牌保存在本机配置目录中）。`;
    }
    return "仅电脑端可用。开启后，本机 AI 助手就能通过安全接口帮你查笔记、改文章和同步（不对外网开放）。";
  }

  private agentsRulesDefinition(): SettingDefinition {
    return {
      name: "Agent 公共规范",
      desc: `编辑团队共用的 AI 写作与协作要求（保存在 ${AGENTS_RULES_PATH}），会自动同步给所有成员。`,
      aliases: ["AGENTS.md", "agents-rules", "Agent 公共规范"],
      render: (setting) => this.addAgentsRulesEntry(setting)
    };
  }

  private pdfMenu(setting:Setting):void {
    const vault=this.app.vault.getName();
    setting.addButton(button=>{
      let enabled=false;
      const refresh=async()=>{
        button.setDisabled(true).setButtonText("正在读取…");
        try {
          enabled=await windowsPdfMenu("query",vault);
          setting.setDesc(enabled ? "当前 Windows 用户已注册 PDF 和 EPUB 右键菜单。移除后可重新绑定当前库。" : `尚未全部注册。为当前 Windows 用户添加或更新两个入口，用「${vault}」临时阅读库外 PDF 和 EPUB。`);
          button.setButtonText(enabled ? "移除右键菜单" : "注册或补齐右键菜单").setDisabled(false);
        } catch { setting.setDesc("无法读取当前用户的注册表设置"); button.setButtonText("读取失败"); }
      };
      void refresh();
      button.onClick(async()=>{
        button.setDisabled(true);
        try {
          if (!enabled && !await requestConfirmation(this.app,{
            title:"注册 Windows PDF / EPUB 右键菜单",message:`将为当前 Windows 用户添加或更新 PDF 和 EPUB 右键入口，使用「${vault}」临时阅读。可随时在此移除。`,confirmText:"注册"
          })) return;
          await windowsPdfMenu(enabled ? "remove" : "register",vault);
        } catch (error) { new Notice(String(error)); }
        finally { await refresh(); }
      });
    });
  }

  private aiBridgeDefinitions() {
    return [
      {
        name: "AI 客户端模式",
        aliases: clientAliases,
        render: (setting: Setting) => renderAiClient(setting, this.app.vault.adapter, this.teamPlugin.teamCoreSettings, () => this.teamPlugin.saveSettings())
      },
      {
        name: "启用本地 AI 桥接服务",
        desc: this.aiBridgeStatusDescription(),
        aliases: ["AI", "MCP", "AGENTS.md", "aiBridgeEnabled"],
        render: (setting) => this.addAiBridgeToggle(setting, "aiBridgeEnabled")
      },
      {
        name: "允许 AI 执行写操作与同步",
        desc: "默认开启。关闭后，AI 不能通过本地桥接修改笔记、调整作者或触发同步。",
        aliases: ["aiBridgeAllowWrite", "AI 写权限"],
        render: (setting) => this.addAiBridgeToggle(setting, "aiBridgeAllowWrite")
      },
      {
        name: "允许 AI 管理私人笔记",
        desc: `默认开启。允许接入的 AI 通过本地桥接读取「${PRIVATE_FOLDER}/」。修改或发布草稿还需开启写权限。`,
        aliases: ["aiBridgeAllowPrivateNotes", "私人笔记 AI"],
        render: (setting) => this.addAiBridgeToggle(setting, "aiBridgeAllowPrivateNotes")
      },
      {
        name: "生成知识库 AI 规范与目录级配置",
        desc: "手动重新生成本机 AI 规范与接入配置文件（平时启动插件会自动维护）。",
        aliases: ["AI 规范", "生成桥接配置"],
        render: (setting) => this.addGenerateAiWorkspaceAction(setting)
      }
    ] satisfies SettingDefinition[];
  }

  private addGenerateAiWorkspaceAction(setting: Setting): void {
    setting.addButton((button) => {
      button.setButtonText("立即生成").onClick(async () => {
        button.setDisabled(true);
        try { await this.teamPlugin.generateAiWorkspaceConfig(); }
        finally { button.setDisabled(false); }
      });
    });
  }

  private renderAiBridgeSettings(container: HTMLElement): void {
    new Setting(container).setName("AI 协作与本地接口").setHeading();
    for (const item of this.aiBridgeDefinitions()) {
      const setting = new Setting(container).setName(item.name);
      if (item.desc) setting.setDesc(item.desc);
      item.render(setting);
    }
    new Setting(container).setName("浏览器剪藏").setHeading();
    this.addCopyClipperPairingAction(
      new Setting(container)
        .setName("浏览器剪藏扩展配对")
        .setDesc("复制一次性配对码粘贴到团队浏览器剪藏扩展，即可实时读取目录树、抓防盗链图并联动看板。")
    );
  }

  private addCopyClipperPairingAction(setting: Setting): void {
    setting.addButton((button) => {
      button.setButtonText("复制配对码").setCta().onClick(async () => {
        button.setDisabled(true);
        try { await this.teamPlugin.copyClipperPairingCode(); }
        finally { button.setDisabled(false); }
      });
    });
  }

  private addAiBridgeToggle(setting: Setting, key: "aiBridgeEnabled" | "aiBridgeAllowWrite" | "aiBridgeAllowPrivateNotes"): void {
    setting.addToggle((toggle) => {
      toggle.setValue(this.teamPlugin.teamCoreSettings[key]).onChange(async (value) => {
        this.teamPlugin.teamCoreSettings[key] = value;
        await this.teamPlugin.saveSettings();
        this.refreshSettings();
      });
    });
  }

  private addAgentsRulesEntry(setting: Setting): void {
    setting.addButton((button) => {
      button
        .setIcon("scroll-text")
        .setTooltip(`编辑 ${AGENTS_RULES_PATH} 中的团队公共 Agent 规范`)
        .onClick(() => void this.openAgentsRulesManager());
      button.buttonEl.appendText("编辑公共规范");
    });
  }

  private async openAgentsRulesManager(): Promise<void> {
    try {
      const { content } = await this.teamPlugin.coordinator.readTeamAgentsRules();
      const defaultContent = buildDefaultAgentsRules(this.app.vault.configDir);
      new AgentsRulesModal(this.app, content, defaultContent, async (nextContent) => {
        await this.teamPlugin.coordinator.saveTeamAgentsRules(nextContent);
        new Notice(`已保存团队公共规范到 ${AGENTS_RULES_PATH}，并更新本机 ${AGENTS_GUIDE_PATH}`);
      }).open();
    } catch (error) {
      new Notice(`读取团队 Agent 公共规范失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private addSharedPluginsEntry(setting: Setting): void {
    setting.setDesc("管理全队统一同步的常用插件。修改会影响所有成员，调整前请先在群里说一声。");
    setting.addButton((button) => {
      button
        .setIcon("settings-2")
        .setTooltip("进入公共插件管理")
        .onClick(() => void this.openSharedPluginManager());
      button.buttonEl.appendText("管理公共插件");
    });
  }

  private async openSharedPluginManager(): Promise<void> {
    const confirmed = await requestConfirmation(this.app, {
      title: "进入公共插件管理",
      message: "这里的更改会修改团队公共插件配置，并在同步后影响所有成员。只有确认自己正在维护团队配置时才应继续。",
      confirmText: "进入管理",
      destructive: true
    });
    if (!confirmed) return;
    new SharedPluginsModal(this.app, (container) => this.renderSharedPlugins(container)).open();
  }

  private addAuthorDisplayMappingsEntry(setting: Setting): void {
    setting.setDesc("把英文拼音用户名显示成中文名字（比如 wangxiaoming → 王小明），只改显示，不影响历史记录。");
    setting.addButton((button) => {
      button
        .setIcon("languages")
        .setTooltip("管理 Git 作者显示名称")
        .onClick(() => void this.openAuthorDisplayMappingsManager());
      button.buttonEl.appendText("管理显示名称");
    });
  }

  private async openAuthorDisplayMappingsManager(): Promise<void> {
    const confirmed = await requestConfirmation(this.app, {
      title: "管理 Git 作者显示名称",
      message: "这里的设置会改变本机笔记标题、提交历史和作者统计中的显示名称。它不会修改 Git 提交或服务器账户；通过配置字符串导入的成员会获得相同显示规则。",
      confirmText: "进入管理",
      destructive: true
    });
    if (!confirmed) return;
    new AuthorDisplayMappingsModal(this.app, this.teamPlugin.teamCoreSettings.authorDisplayMappings, async (mappings) => {
      this.teamPlugin.teamCoreSettings.authorDisplayMappings = mappings;
      await this.teamPlugin.saveSettings();
      this.teamPlugin.refreshAuthorDisplays();
      this.refreshSettings();
      new Notice("Git 作者显示名称已保存");
    }).open();
  }

  private remoteConfigDefinition(): SettingDefinition {
    return {
      name: "服务器加密配置",
      desc: remoteConfigDescription,
      aliases: ["服务器配置", "remoteConfigUrl", "加密配置", "从服务器拉取"],
      render: (setting) => this.addRemoteConfigControl(setting)
    };
  }

  private remoteConfigPushDefinition(): SettingDefinition {
    return {
      name: "推送团队加密配置到服务器",
      desc: "仅管理员修改团队配置后使用：使用上方已填好的服务器配置地址，将本机当前团队配置端到端加密并覆盖上传到服务器。",
      aliases: ["加密推送到服务器", "推送配置", "remoteConfigPush"],
      render: (setting) => this.addRemoteConfigPushControl(setting)
    };
  }

  private addRemoteConfigControl(setting: Setting): void {
    setting.setDesc(remoteConfigDescription);
    setting.setClass("team-core-config-transfer");
    setting.setClass("team-core-remote-config");
    const urlInput = setting.controlEl.createEl("input", {
      type: "text",
      placeholder: "服务器配置地址（如 https://example.com/team-core-inbox/api/team-config）",
      cls: "team-core-remote-url-input"
    });
    urlInput.value = this.teamPlugin.teamCoreSettings.remoteConfigUrl;
    urlInput.setAttr("aria-label", "服务器配置地址");
    urlInput.addEventListener("change", () => {
      this.teamPlugin.teamCoreSettings.remoteConfigUrl = urlInput.value.trim();
      void this.teamPlugin.saveSettings();
    });

    const passInput = setting.controlEl.createEl("input", {
      type: "password",
      placeholder: "团队口令（至少 4 位）",
      cls: "team-core-remote-pass-input"
    });
    passInput.setAttr("aria-label", "团队口令");

    const pullButton = setting.controlEl.createEl("button", { text: "从服务器拉取", cls: "team-core-config-action mod-cta" });
    pullButton.type = "button";

    pullButton.addEventListener("click", () => {
      void (async () => {
        pullButton.disabled = true;
        try {
          const current = this.teamPlugin.teamCoreSettings;
          const result = await fetchRemoteTeamConfig(
            urlInput.value,
            current.gitUsername,
            current.gitPassword,
            passInput.value,
            current
          );
          this.teamPlugin.teamCoreSettings = applyFetchedTeamSettings(this.teamPlugin.teamCoreSettings, result.settings);
          await this.teamPlugin.saveSettings();
          this.teamPlugin.refreshAuthorDisplays();
          passInput.value = "";
          const meta = result.updatedBy ? `（由 ${result.updatedBy} 更新）` : "";
          new Notice(`已从服务器解密并导入团队配置${meta}`);
          this.refreshSettings();
        } catch (error) {
          new Notice(error instanceof Error ? error.message : "从服务器拉取配置失败", 8000);
        } finally {
          pullButton.disabled = false;
        }
      })();
    });
  }

  private addRemoteConfigPushControl(setting: Setting): void {
    setting.setDesc("仅管理员修改团队配置后使用：使用上方已填好的服务器配置地址，将本机当前团队配置端到端加密并覆盖上传到服务器。");
    setting.setClass("team-core-config-transfer");
    setting.setClass("team-core-remote-config");
    const passInput = setting.controlEl.createEl("input", {
      type: "password",
      placeholder: "输入团队口令（至少 4 位）",
      cls: "team-core-remote-pass-input"
    });
    passInput.setAttr("aria-label", "推送用团队口令");

    const pushButton = setting.controlEl.createEl("button", {
      text: "加密推送到服务器",
      cls: "team-core-config-action team-core-warning-button"
    });
    pushButton.type = "button";

    pushButton.addEventListener("click", () => {
      void (async () => {
        pushButton.disabled = true;
        try {
          const current = this.teamPlugin.teamCoreSettings;
          const url = current.remoteConfigUrl.trim();
          if (!url) {
            new Notice("请先在顶部「服务器加密配置」中填写服务器配置地址", 6000);
            return;
          }
          const meta = await pushRemoteTeamConfig(
            url,
            current.gitUsername,
            current.gitPassword,
            passInput.value,
            current
          );
          passInput.value = "";
          new Notice(`已在本机加密并推送团队配置到服务器${meta.etag ? `（版本 ${meta.etag}）` : ""}`);
        } catch (error) {
          new Notice(error instanceof Error ? error.message : "推送服务器配置失败", 8000);
        } finally {
          pushButton.disabled = false;
        }
      })();
    });
  }

  private addTransferControl(transfer: Setting): void {
    transfer.setDesc("配置串含团队密码和附件存储凭据，未经加密。导入后如使用个人密码或令牌，请重新填写。");
    transfer.setClass("team-core-config-transfer");
    const configInput = transfer.controlEl.createEl("input", { type: "text", placeholder: "粘贴配置字符串", cls: "team-core-config-input" });
    configInput.setAttr("aria-label", "配置字符串");
    const importButton = transfer.controlEl.createEl("button", { text: "导入配置", cls: "team-core-config-action" });
    importButton.type = "button";
    importButton.addEventListener("click", () => {
      try {
        this.teamPlugin.teamCoreSettings = importSettings(configInput.value, this.teamPlugin.teamCoreSettings);
        void this.teamPlugin.saveSettings().then(() => { new Notice("配置已导入"); this.refreshSettings(); });
      } catch (error) { new Notice(error instanceof Error ? error.message : "配置导入失败"); }
    });
    const exportButton = transfer.controlEl.createEl("button", { text: "复制导出字符串", cls: "team-core-config-action" });
    exportButton.type = "button";
    exportButton.addEventListener("click", () => void navigator.clipboard.writeText(exportSettings(this.teamPlugin.teamCoreSettings)).then(() => new Notice("配置字符串已复制")));
  }

  private addPrivateTransferControl(transfer: Setting): void {
    transfer.setDesc(privateTransferDescription);
    transfer.setClass("team-core-config-transfer");
    const input = transfer.controlEl.createEl("input", { type: "text", placeholder: "粘贴私人笔记配置字符串", cls: "team-core-config-input" });
    input.setAttr("aria-label", "私人笔记配置字符串");
    const importButton = transfer.controlEl.createEl("button", { text: "导入私人配置", cls: "team-core-config-action" });
    importButton.type = "button";
    importButton.addEventListener("click", () => {
      void this.teamPlugin.coordinator.configurePrivateSync(input.value).then(() => {
        new Notice("私人笔记配置已导入");
        this.refreshSettings();
      }).catch(error => new Notice(error instanceof Error ? error.message : "私人笔记配置导入失败"));
    });
    const exportButton = transfer.controlEl.createEl("button", { text: "复制私人配置", cls: "team-core-config-action" });
    exportButton.type = "button";
    exportButton.addEventListener("click", () => {
      void Promise.resolve().then(() => navigator.clipboard.writeText(exportPrivateSettings(this.teamPlugin.teamCoreSettings)))
        .then(() => new Notice("私人笔记配置字符串已复制"))
        .catch(error => new Notice(error instanceof Error ? error.message : "复制私人配置失败"));
    });
  }

  private addPrivateSyncAction(setting: Setting): void {
    setting.addButton((button) => {
      button.setButtonText("同步私人笔记").setCta();
      button.onClick(() => void this.teamPlugin.syncPrivateNotes());
    });
  }

  private addPrivatePullAction(setting: Setting): void {
    setting.addButton((button) => {
      button.setButtonText("从远端导入");
      button.onClick(() => void this.teamPlugin.pullPrivateNotes());
    });
  }

  private addPrivateOverwriteAction(setting: Setting): void {
    setting.addButton((button) => {
      button.setButtonText("清空并从远端恢复");
      button.buttonEl.addClass("team-core-destructive-button");
      button.onClick(() => void this.teamPlugin.confirmPrivateRemoteOverwrite());
    });
  }

  private refreshSettings(): void {
    const update = (this as { update?: () => void }).update;
    if (typeof update === "function") update.call(this);
    else this.renderLegacySettings();
  }

  private async localPluginVersion(id: string) {
    const root = `${this.app.vault.configDir}/plugins/${id}`;
    try {
      if (!await this.app.vault.adapter.exists(`${root}/main.js`)) return;
      const meta = JSON.parse(await this.app.vault.adapter.read(`${root}/manifest.json`)) as {id?:string; version?:string};
      return meta.id === id ? meta : undefined;
    } catch { return undefined; }
  }

  private async renderSharedPlugins(container: HTMLElement): Promise<void> {
    try {
      const vault = createVaultAdapter(this.app.vault.adapter);
      const admin = await this.teamPlugin.coordinator.canPublishSharedPlugins();
      const [localPlugins, legacyIds, doc] = await Promise.all([
        admin ? listLocalCommunityPlugins(vault, this.app.vault.configDir) : [],
        readSharedPluginIds(vault, this.app.vault.configDir),
        readSharedPluginDocument(vault)
      ]);
      const v2Manifest = doc?.version === 2 ? doc : undefined;
      container.empty();

      // Top quick actions: pull/sync for everyone + one-click migration for legacy Git-tracked plugins
      const actionsSetting = new Setting(container)
        .setName("公共插件分发")
        .setDesc(v2Manifest
          ? "当前由团队对象存储统一分发公共插件，普通成员只拉取不推送；本地插件个人配置默认保留。"
          : "可将公共插件迁至对象存储统一分发，避免成员端插件版本差异或配置文件改动污染团队仓库。");
      if (v2Manifest) {
        actionsSetting.addButton((button) => {
          button.setButtonText("立即同步公共插件").setCta().onClick(async () => {
            button.setDisabled(true);
            try {
              const res = await this.teamPlugin.coordinator.syncSharedPluginsV2Now();
              new Notice(res.changed ? `已更新 ${res.updatedPlugins.length} 个团队公共插件` : "本机公共插件已是最新");
              await this.renderSharedPlugins(container);
            } catch (error) {
              new Notice(`同步公共插件失败：${error instanceof Error ? error.message : String(error)}`, 10_000);
            } finally {
              button.setDisabled(false);
            }
          });
        });
      }
      if (admin && legacyIds.length) {
        actionsSetting.addButton((button) => {
          button.setButtonText("迁移至对象存储分发").onClick(async () => {
            button.setDisabled(true);
            try {
              const res = await this.teamPlugin.coordinator.migrateSharedPluginsToV2();
              new Notice(`已将 ${res.migrated.length} 个公共插件迁至对象存储分发，请同步提交变更`);
              await this.renderSharedPlugins(container);
            } catch (error) {
              new Notice(`迁移公共插件失败：${error instanceof Error ? error.message : String(error)}`, 10_000);
            } finally {
              button.setDisabled(false);
            }
          });
        });
      }

      // Section 1: Published team plugin catalog (pull/reinstall for all members)
      if (v2Manifest && Object.keys(v2Manifest.plugins).length) {
        new Setting(container).setName("团队已发布插件").setDesc("可安装或重新安装团队版本。本机修改不会自动上传。").setHeading();
        for (const [id, entry] of Object.entries(v2Manifest.plugins).sort(([a], [b]) => a.localeCompare(b))) {
          const local = admin ? localPlugins.find((p) => p.id === id) : await this.localPluginVersion(id);
          const status = !local
            ? "未安装"
            : local.version === entry.version
              ? "已同步"
              : `本机 v${local.version ?? "?"} → 团队 v${entry.version}`;
          const detail = `${id} · v${entry.version} · ${entry.enabled ? "默认启用" : "默认停用"} · ${status}`;
          const publishedRow = new Setting(container)
            .setName(entry.name || id)
            .setDesc(detail)
            .addButton((button) => {
              button.setButtonText("重装").onClick(async () => {
                button.setDisabled(true);
                try {
                  await this.teamPlugin.coordinator.syncSharedPluginsV2Now(id);
                  new Notice(`已重新同步 ${entry.name || id}`);
                  await this.renderSharedPlugins(container);
                } catch (error) {
                  new Notice(`重装失败：${error instanceof Error ? error.message : String(error)}`, 10_000);
                } finally {
                  button.setDisabled(false);
                }
              });
            });
          if (admin) publishedRow.addButton((button) => {
              button.setButtonText("移出").onClick(async () => {
                button.setDisabled(true);
                try {
                  await this.teamPlugin.coordinator.removeSharedPluginV2(id);
                  new Notice(`已将 ${entry.name || id} 移出团队公共插件清单`);
                  await this.renderSharedPlugins(container);
                } catch (error) {
                  new Notice(`移出失败：${error instanceof Error ? error.message : String(error)}`, 10_000);
                } finally {
                  button.setDisabled(false);
                }
              });
            });
        }
      }

      // Section 2: Local installed plugins for admin publishing / snapshot updates
      if (!admin || legacyIds.length) return;
      new Setting(container).setName("管理员发布本地插件").setHeading();
      if (!localPlugins.length) {
        container.createEl("p", { text: "尚未发现其他已安装插件。安装插件后重新打开此窗口即可发布。", cls: "team-core-shared-plugins-empty" });
        return;
      }
      for (const plugin of localPlugins) {
        const published = v2Manifest?.plugins[plugin.id];
        let forceOverride = false;
        let enabled = published?.enabled ?? true;
        const detail = `${plugin.id}${plugin.version ? ` · v${plugin.version}` : ""}${published ? ` · 团队已发布 v${published.version}` : " · 仅本机"}`;
        const row = new Setting(container)
          .setName(plugin.name)
          .setDesc(detail);
        row.addToggle(toggle => toggle.setValue(enabled).setTooltip("团队启用").onChange(value => { enabled = value; }));
        row.addToggle((toggle) => {
          toggle.setValue(false);
          toggle.setTooltip("强制覆盖成员配置（仅生效一次）");
          toggle.onChange((value) => { forceOverride = value; });
        });
        row.addButton((button) => {
          button.setButtonText(published ? "发布更新" : "发布到团队").onClick(async () => {
            button.setDisabled(true);
            try {
              await this.teamPlugin.coordinator.publishSharedPluginV2(plugin.id, {
                enabled,
                forceConfigOverride: forceOverride
              });
              new Notice(`已发布 ${plugin.name}${forceOverride ? "（含单次配置覆盖）" : ""}，同步后生效`);
              await this.renderSharedPlugins(container);
            } catch (error) {
              new Notice(`发布公共插件失败：${error instanceof Error ? error.message : String(error)}`, 10_000);
            } finally {
              button.setDisabled(false);
            }
          });
        });
      }
    } catch (error) {
      container.empty();
      container.createEl("p", { text: `无法读取公共插件清单：${error instanceof Error ? error.message : String(error)}`, cls: "team-core-shared-plugins-error" });
    }
  }

  private addTextControl(setting: Setting, key: TextSettingKey, secret: boolean): void {
    setting.addText((component) => {
      component.setValue(this.teamPlugin.teamCoreSettings[key]);
      component.inputEl.type = secret ? "password" : "text";
      component.onChange(async (value) => {
        this.teamPlugin.teamCoreSettings[key] = value;
        await this.teamPlugin.saveSettings();
      });
    });
  }

  private addPrivateTextControl(setting: Setting, key: PrivateTextSettingKey, secret: boolean): void {
    setting.addText((component) => {
      component.setValue(this.teamPlugin.teamCoreSettings[key]);
      component.inputEl.type = secret ? "password" : "text";
      // Only a committed address is a new storage target, not every keystroke.
      component.inputEl.addEventListener("change", () => {
        void this.teamPlugin.coordinator.configurePrivateSync({ [key]: component.inputEl.value }).catch(error => {
          component.setValue(this.teamPlugin.teamCoreSettings[key]);
          new Notice(error instanceof Error ? error.message : "保存私人笔记配置失败");
        });
      });
    });
  }

  private addAutoSyncIdleControl(setting: Setting): void {
    setting.settingEl.empty();
    setting.settingEl.addClass("team-core-auto-sync-window");
    const sentence = setting.settingEl.createDiv({ cls: "team-core-auto-sync-window-sentence" });
    sentence.appendText("无操作");
    const input = sentence.createEl("input", { type: "number", cls: "team-core-auto-sync-window-input" });
    input.min = "1";
    input.step = "1";
    input.value = String(Math.round(this.teamPlugin.teamCoreSettings.autoSyncIdleMs / 1_000));
    sentence.appendText("秒后同步");
    const idleDesc = "开启自动同步后，停笔超过设定秒数就会自动同步一次；手动点同步不用等。";
    const iconEl = sentence.createSpan({ cls: "team-core-setting-info-icon" });
    iconEl.setAttr("tabindex", "0");
    iconEl.setAttr("role", "button");
    iconEl.setAttr("aria-label", idleDesc);
    setIcon(iconEl, "info");
    setTooltip(iconEl, idleDesc, { placement: "top" });
    iconEl.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      new Notice(idleDesc, 6000);
    });
    input.addEventListener("change", () => {
      const seconds = Number(input.value);
      if (!Number.isFinite(seconds) || seconds < 1) {
        input.value = String(Math.round(this.teamPlugin.teamCoreSettings.autoSyncIdleMs / 1_000));
        return;
      }
      const next = Math.round(seconds) * 1_000;
      if (next === this.teamPlugin.teamCoreSettings.autoSyncIdleMs) return;
      this.teamPlugin.teamCoreSettings.autoSyncIdleMs = next;
      void this.teamPlugin.saveSettings();
    });
  }

  private addToggleControl(setting: Setting, key: "autoSync" | "lazyAttachments"): void {
    setting.addToggle((component) => {
      component.setValue(this.teamPlugin.teamCoreSettings[key]);
      component.onChange(async (value) => {
        this.teamPlugin.teamCoreSettings[key] = value;
        await this.teamPlugin.saveSettings();
      });
    });
  }

  private addPrivateToggle(setting: Setting): void {
    setting.addToggle((component) => {
      component.setValue(this.teamPlugin.teamCoreSettings.privateSyncEnabled);
      component.onChange(async (enabled) => {
        try {
          await this.teamPlugin.coordinator.setPrivateSyncEnabled(enabled);
        } catch (error) { new Notice(error instanceof Error ? error.message : "切换私人笔记同步失败"); }
        this.refreshSettings();
      });
    });
  }

  private addPrivateFollowToggle(setting: Setting): void {
    setting.addToggle((component) => {
      component.setValue(this.teamPlugin.teamCoreSettings.privateSyncWithTeam);
      component.onChange(async (enabled) => {
        try { await this.teamPlugin.coordinator.configurePrivateSync({ privateSyncWithTeam: enabled }); }
        catch (error) {
          component.setValue(this.teamPlugin.teamCoreSettings.privateSyncWithTeam);
          new Notice(error instanceof Error ? error.message : "保存私人笔记配置失败");
        }
      });
    });
  }

  private addPrivateProviderControl(setting: Setting): void {
    setting.addDropdown((dropdown) => {
      dropdown.addOption("webdav", "WebDAV");
      dropdown.addOption("s3", "S3 对象存储");
      dropdown.setValue(this.teamPlugin.teamCoreSettings.privateSyncProvider);
      dropdown.onChange(async (value) => {
        const provider = value === "s3" ? "s3" : "webdav";
        if (this.teamPlugin.teamCoreSettings.privateSyncProvider === provider) return;
        try {
          await this.teamPlugin.coordinator.configurePrivateSync({ privateSyncProvider: provider });
        } catch (error) { new Notice(error instanceof Error ? error.message : "切换私人笔记存储失败"); }
        this.refreshSettings();
      });
    });
  }

  private addAttachmentProviderControl(setting: Setting): void {
    setting.addDropdown((dropdown) => {
      dropdown.addOption("s3", "S3 对象存储");
      dropdown.addOption("webdav", "WebDAV");
      dropdown.setValue(this.teamPlugin.teamCoreSettings.attachmentStorageProvider);
      dropdown.onChange(async (value) => {
        const provider = value === "webdav" ? "webdav" : "s3";
        if (this.teamPlugin.teamCoreSettings.attachmentStorageProvider === provider) return;
        this.teamPlugin.teamCoreSettings.attachmentStorageProvider = provider;
        await this.teamPlugin.saveSettings();
        this.refreshSettings();
      });
    });
  }

  private privateS3Name(key: PrivateTextSettingKey): string {
    return ({
      privateS3Endpoint: "S3 Endpoint",
      privateS3Region: "S3 Region",
      privateS3Bucket: "S3 Bucket / Space",
      privateS3Prefix: "S3 Prefix",
      privateS3AccessKey: "S3 Access Key",
      privateS3SecretKey: "S3 Secret Key"
    } as Partial<Record<PrivateTextSettingKey, string>>)[key] ?? key;
  }
}
