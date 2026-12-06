import { Notice, PluginSettingTab, Setting, setIcon, setTooltip, type App, type Plugin, type SettingDefinition, type SettingDefinitionItem } from "obsidian";
import { exportPrivateSettings, exportSettings, importPrivateSettings, importSettings } from "../config";
import type { TeamCoreSettings } from "../types";
import { createVaultAdapter } from "../vault";
import type { SyncCoordinator } from "../sync";
import { listLocalCommunityPlugins, readSharedPluginIds } from "../shared-plugins";
import { requestConfirmation } from "../confirm";
import { AGENTS_GUIDE_PATH, AGENTS_RULES_PATH, PRIVATE_FOLDER } from "../constants";
import { buildDefaultAgentsRules } from "../agents-guide";
import type { AiBridgeRuntimeInfo } from "../ai-bridge";
import { fetchRemoteTeamConfig, pushRemoteTeamConfig } from "../remote-config";
import { AgentsRulesModal, AuthorDisplayMappingsModal, SharedPluginsModal } from "./settings-modals";

type TeamCorePluginHost = Plugin & {
  teamCoreSettings: TeamCoreSettings;
  coordinator: SyncCoordinator;
  saveSettings(): Promise<void>;
  handleSyncAction(): Promise<void>;
  pullQqInbox(notifyWhenEmpty?: boolean): Promise<void>;
  openConflictEditor(): Promise<void>;
  downloadAllRemoteAttachments(): Promise<void>;
  normalizeAllAttachments(): Promise<void>;
  migratePublicAttachments(): Promise<void>;
  syncPrivateNotes(): Promise<void>;
  pullPrivateNotes(): Promise<void>;
  confirmPrivateRemoteOverwrite(): Promise<void>;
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
};

type TextSettingKey = "gitUrl" | "gitUsername" | "gitPassword" | "s3Endpoint" | "s3Region" | "s3Bucket" | "s3Prefix" | "s3AccessKey" | "s3SecretKey" | "attachmentWebdavUrl" | "attachmentWebdavUsername" | "attachmentWebdavPassword";
type PrivateTextSettingKey = "privateWebdavUrl" | "privateWebdavUsername" | "privateWebdavPassword" | "privateS3Endpoint" | "privateS3Region" | "privateS3Bucket" | "privateS3Prefix" | "privateS3AccessKey" | "privateS3SecretKey";

export class TeamCoreSettingTab extends PluginSettingTab {
  private readonly teamCorePlugin: TeamCorePluginHost;

  constructor(app: App, plugin: TeamCorePluginHost) {
    super(app, plugin);
    this.teamCorePlugin = plugin;
  }

  private get teamPlugin(): TeamCorePluginHost { return this.teamCorePlugin; }

  getSettingDefinitions(): SettingDefinitionItem[] {
    return [
      this.group("Git", [
        this.textDefinition("Git 远端 URL", "gitUrl", false),
        this.textDefinition("个人 username", "gitUsername", false),
        this.textDefinition("团队密码", "gitPassword", true)
      ]),
      this.group("公共附件存储", this.attachmentStorageDefinitions()),
      this.group("同步", [
        this.toggleDefinition("启用自动同步", "autoSync", "关闭后不会因保存自动同步，只能通过“立即同步”手动执行。"),
        this.toggleDefinition("按需下载附件", "lazyAttachments", "开启后仅在打开笔记时自动拉取缺失附件，大幅降低移动端与大库同步耗时。"),
        this.autoSyncIdleDefinition(),
        this.syncQuickActionsDefinition(),
        this.downloadAllAttachmentsDefinition(),
        this.cloneRemoteDefinition(),
        this.remoteOverwriteDefinition()
      ]),
      this.group("团队视图", [this.teamViewsDefinition()]),
      this.group("私人笔记多端同步", this.privateSyncDefinitions()),
      this.group("AI 协作与本地接口", this.aiBridgeDefinitions()),
      this.group("团队公共插件", [this.sharedPluginsDefinition()]),
      this.group("Git 作者显示", [this.authorDisplayMappingsDefinition()]),
      this.group("快速导入 / 导出", [this.remoteConfigDefinition(), this.transferDefinition()]),
      this.group("维护与诊断", this.maintenanceDefinitions())
    ];
  }

  display(): void {
    this.renderLegacySettings();
  }

  private renderLegacySettings(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass("team-core-settings");
    new Setting(containerEl).setName("Git").setHeading();
    this.addTextControl(new Setting(containerEl).setName("Git 远端 URL"), "gitUrl", false);
    this.addTextControl(new Setting(containerEl).setName("个人 username"), "gitUsername", false);
    this.addTextControl(new Setting(containerEl).setName("团队密码"), "gitPassword", true);
    new Setting(containerEl).setName("公共附件存储").setHeading();
    this.addAttachmentProviderControl(new Setting(containerEl).setName("存储方式").setDesc("团队公共附件会以 sha-256 命名并存入此处。切换前请确保所有成员已导入相同配置。"));
    if (this.teamPlugin.teamCoreSettings.attachmentStorageProvider === "webdav") {
      this.addTextControl(new Setting(containerEl).setName("WebDAV 地址").setDesc("填写团队共享的 WebDAV collection 地址。插件会在其中自动创建公共附件目录。"), "attachmentWebdavUrl", false);
      this.addTextControl(new Setting(containerEl).setName("WebDAV 用户名"), "attachmentWebdavUsername", false);
      this.addTextControl(new Setting(containerEl).setName("WebDAV 密码"), "attachmentWebdavPassword", true);
    } else {
      for (const [name, key, secret] of [["Endpoint", "s3Endpoint", false], ["Region", "s3Region", false], ["Bucket / Space", "s3Bucket", false], ["Prefix", "s3Prefix", false], ["Access Key", "s3AccessKey", true], ["Secret Key", "s3SecretKey", true]] as const) this.addTextControl(new Setting(containerEl).setName(name), key, secret);
    }
    this.addAttachmentMigrationAction(new Setting(containerEl).setName("迁移已有附件到当前存储").setDesc("切换公共附件存储后执行。会复制清单中的全部附件到当前存储，不修改 Git、Markdown 或旧存储。"));
    this.addNormalizeAttachmentsAction(new Setting(containerEl).setName("规范化全部附件").setDesc("扫描公共笔记并统一重命名与更新附件引用，适用于初次迁移或修复外部变更。"));
    new Setting(containerEl).setName("同步").setHeading();
    this.addToggleControl(new Setting(containerEl).setName("启用自动同步").setDesc("关闭后不会因保存自动同步，只能通过“立即同步”手动执行。"), "autoSync");
    this.addToggleControl(new Setting(containerEl).setName("按需下载附件").setDesc("开启后仅在打开笔记时自动拉取缺失附件，大幅降低移动端与大库同步耗时。"), "lazyAttachments");
    this.addAutoSyncIdleControl(new Setting(containerEl));
    this.addSyncQuickActions(new Setting(containerEl).setName("快捷同步操作").setDesc("手动执行双向同步、拉取灵感收件箱或处理同步冲突。"));
    this.addDownloadAllAttachmentsAction(new Setting(containerEl).setName("下载全部远端附件").setDesc("一次性把远端公共附件全部缓存到本机，便于离线浏览。"));
    this.addCloneRemoteAction(new Setting(containerEl).setName("从远端知识库导入").setDesc("适用于新成员首次在空知识库中接入已有团队远端。"));
    this.addRemoteOverwriteEntry(new Setting(containerEl).setName("重置本地并重新同步"));
    new Setting(containerEl).setName("团队视图").setHeading();
    this.addTeamViewsActions(new Setting(containerEl).setName("打开团队视图").setDesc("快速打开团队看板、查看未同步的本地修改或浏览提交历史。"));
    this.renderPrivateSyncSettings(containerEl);
    this.renderAiBridgeSettings(containerEl);
    new Setting(containerEl).setName("团队公共插件").setHeading();
    this.addSharedPluginsEntry(new Setting(containerEl).setName("公共插件管理"));
    new Setting(containerEl).setName("Git 作者显示").setHeading();
    this.addAuthorDisplayMappingsEntry(new Setting(containerEl).setName("Git 作者显示名称"));
    new Setting(containerEl).setName("快速导入 / 导出").setHeading();
    this.addRemoteConfigControl(new Setting(containerEl).setName("服务器加密配置"));
    this.addTransferControl(new Setting(containerEl).setName("配置字符串"));
    this.renderMaintenanceSettings(containerEl);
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

  private group(heading: string, items: SettingDefinition[]): SettingDefinitionItem {
    return {
      type: "group",
      heading,
      cls: "team-core-settings",
      items: items.map((item) => this.wrapCompactDefinition(item))
    };
  }

  private textDefinition(name: string, key: TextSettingKey, secret: boolean): SettingDefinition {
    return { name, aliases: [String(key)], render: (setting) => this.addTextControl(setting, key, secret) };
  }

  private autoSyncIdleDefinition(): SettingDefinition {
    return {
      name: "无操作后同步",
      desc: "任意公共修改都会重置倒计时；独立私人笔记同步使用同一等待时间。手动同步不等待。",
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
      desc: "保留远端，清空本地公共知识库和 Git 元数据，再从远端完整下载。",
      aliases: ["清空本地", "覆盖导入", "强制导入", "重新同步整个仓库"],
      render: (setting) => this.addRemoteOverwriteEntry(setting)
    };
  }

  private attachmentStorageDefinitions(): SettingDefinition[] {
    const definitions: SettingDefinition[] = [{
      name: "存储方式",
      desc: "团队公共附件会以 sha-256 命名并存入此处。切换前请确保所有成员已导入相同配置。",
      render: (setting) => this.addAttachmentProviderControl(setting)
    }];
    if (this.teamPlugin.teamCoreSettings.attachmentStorageProvider === "webdav") {
      definitions.push(
        { name: "WebDAV 地址", desc: "填写团队共享的 WebDAV collection 地址。插件会自动创建公共附件目录。", render: (setting) => this.addTextControl(setting, "attachmentWebdavUrl", false) },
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
      desc: "切换公共附件存储后执行。会复制清单中的全部附件到当前存储，不修改 Git、Markdown 或旧存储。",
      render: (setting) => this.addAttachmentMigrationAction(setting)
    });
    definitions.push({
      name: "规范化全部附件",
      desc: "扫描公共笔记并统一重命名与更新附件引用，适用于初次迁移或修复外部变更。",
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
      desc: "手动执行双向同步、拉取灵感收件箱或处理同步冲突。",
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
      desc: "一次性把远端公共附件全部缓存到本机，便于离线浏览。",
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
      desc: "适用于新成员首次在空知识库中接入已有团队远端。",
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

  private teamViewsDefinition(): SettingDefinition {
    return {
      name: "打开团队视图",
      desc: "快速打开团队看板、查看未同步的本地修改或浏览提交历史。",
      aliases: ["团队看板", "本地修改", "提交历史"],
      render: (setting) => this.addTeamViewsActions(setting)
    };
  }

  private addTeamViewsActions(setting: Setting): void {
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

  private maintenanceDefinitions(): SettingDefinition[] {
    return [
      {
        name: "诊断日志",
        desc: "遇到同步异常时可导出脱敏诊断日志或复制到剪贴板，发送给管理员排查。",
        aliases: ["导出诊断日志", "复制诊断信息", "排错"],
        render: (setting) => this.addDiagnosticsActions(setting)
      },
      {
        name: "初始化并同步当前知识库",
        desc: "仅限管理员创建全新的空远端仓库时使用；普通成员请使用“从远端知识库导入”。",
        aliases: ["初始化远端", "管理员建库"],
        render: (setting) => this.addInitializeRemoteAction(setting)
      },
      {
        name: "测试：清空远端 Git 与公共附件",
        desc: "仅用于测试环境，会删除远端主分支和公共附件对象，并要求二次确认。生产库切勿点击。",
        aliases: ["清空远端", "测试清空"],
        render: (setting) => this.addClearRemoteAction(setting)
      }
    ];
  }

  private renderMaintenanceSettings(container: HTMLElement): void {
    new Setting(container).setName("维护与诊断").setHeading();
    this.addDiagnosticsActions(new Setting(container).setName("诊断日志").setDesc("遇到同步异常时可导出脱敏诊断日志或复制到剪贴板，发送给管理员排查。"));
    this.addInitializeRemoteAction(new Setting(container).setName("初始化并同步当前知识库").setDesc("仅限管理员创建全新的空远端仓库时使用；普通成员请使用“从远端知识库导入”。"));
    this.addClearRemoteAction(new Setting(container).setName("测试：清空远端 Git 与公共附件").setDesc("仅用于测试环境，会删除远端主分支和公共附件对象，并要求二次确认。生产库切勿点击。"));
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
      button.setButtonText("初始化远端").onClick(() => void this.teamPlugin.confirmInitialize());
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
    setting.setDesc("远端 Git 与公共附件存储保持不变；清空本地公共知识库和 Git 元数据后，从远端完整下载。请先备份。");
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
      desc: "仅供负责维护团队插件配置的核心成员使用。",
      aliases: ["团队插件", "共享插件", "插件同步", "gitignore"],
      render: (setting) => this.addSharedPluginsEntry(setting)
    };
  }

  private authorDisplayMappingsDefinition(): SettingDefinition {
    return {
      name: "Git 作者显示名称",
      desc: "将 Git 历史中的原始作者名映射为本地显示名称，不修改 Git 提交。",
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

  private privateSyncDefinitions(): SettingDefinition[] {
    const definitions: SettingDefinition[] = [{
      name: "启用私人笔记多端同步",
      desc: "默认关闭。开启后，“私人笔记/”会通过你自己的 WebDAV 或 S3 账号同步，不会进入团队 Git、团队公共附件存储或团队配置字符串。",
      aliases: ["私人同步", "WebDAV", "私人 S3"],
      render: (setting) => this.addPrivateToggle(setting)
    }];
    if (!this.teamPlugin.teamCoreSettings.privateSyncEnabled) return definitions;
    definitions.push({
      name: "随公共知识库一并同步",
      desc: "默认关闭。开启后，普通同步、初始化、远端导入和重置本地公共知识库会执行对应的私人笔记同步操作。",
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
      desc: "仅同步“私人笔记/”，不会提交或拉取团队知识库。",
      render: (setting) => this.addPrivateSyncAction(setting)
    });
    definitions.push({
      name: "从远端导入私人笔记",
      desc: "只下载远端新增或更新的私人笔记，不向远端上传或删除文件。",
      render: (setting) => this.addPrivatePullAction(setting)
    });
    definitions.push({
      name: "重置私人笔记并重新同步",
      desc: "清空本地“私人笔记/”后从远端完整恢复，远端不会修改。",
      render: (setting) => this.addPrivateOverwriteAction(setting)
    });
    return definitions;
  }

  private renderPrivateSyncSettings(container: HTMLElement): void {
    new Setting(container).setName("私人笔记多端同步").setHeading();
    const toggle = new Setting(container).setName("启用私人笔记多端同步").setDesc("默认关闭。开启后，“私人笔记/”会通过你自己的 WebDAV 或 S3 账号同步，不会进入团队 Git、团队公共附件存储或团队配置字符串。");
    this.addPrivateToggle(toggle);
    if (!this.teamPlugin.teamCoreSettings.privateSyncEnabled) return;
    this.addPrivateFollowToggle(new Setting(container).setName("随公共知识库一并同步").setDesc("默认关闭。开启后，普通同步、初始化、远端导入和重置本地公共知识库会执行对应的私人笔记同步操作。"));
    const provider = new Setting(container).setName("同步方式").setDesc("仅同步“私人笔记/”目录。切换方式会重置本机同步快照，不会删除任何文件。");
    this.addPrivateProviderControl(provider);
    if (this.teamPlugin.teamCoreSettings.privateSyncProvider === "webdav") {
      this.addPrivateTextControl(new Setting(container).setName("WebDAV 地址").setDesc("填写 WebDAV collection 地址，例如 nextcloud 的 WebDAV 文件目录。插件会在其中自动创建私人同步目录。"), "privateWebdavUrl", false);
      this.addPrivateTextControl(new Setting(container).setName("WebDAV 用户名"), "privateWebdavUsername", false);
      this.addPrivateTextControl(new Setting(container).setName("WebDAV 密码"), "privateWebdavPassword", true);
    } else {
      for (const key of ["privateS3Endpoint", "privateS3Region", "privateS3Bucket", "privateS3Prefix", "privateS3AccessKey", "privateS3SecretKey"] as const) {
        this.addPrivateTextControl(new Setting(container).setName(this.privateS3Name(key)), key, key === "privateS3AccessKey" || key === "privateS3SecretKey");
      }
    }
    this.addPrivateTransferControl(new Setting(container).setName("私人笔记配置字符串"));
    this.addPrivateSyncAction(new Setting(container).setName("立即同步私人笔记").setDesc("仅同步“私人笔记/”，不会提交或拉取团队知识库。"));
    this.addPrivatePullAction(new Setting(container).setName("从远端导入私人笔记").setDesc("只下载远端新增或更新的私人笔记，不向远端上传或删除文件。"));
    this.addPrivateOverwriteAction(new Setting(container).setName("重置私人笔记并重新同步").setDesc("清空本地“私人笔记/”后从远端完整恢复，远端不会修改。"));
  }

  private privateTransferDefinition(): SettingDefinition {
    return { name: "私人笔记配置字符串", desc: "仅导入或导出你的私人 WebDAV/S3 设置，不包含团队配置或同步快照。", render: (setting) => this.addPrivateTransferControl(setting) };
  }

  private aiBridgeStatusDescription(): string {
    const info = this.teamPlugin.getAiBridgeRuntimeInfo();
    if (info.running && info.port) {
      return `运行中：127.0.0.1:${info.port}（仅本机回环访问，鉴权令牌保存在本机配置目录中）。`;
    }
    return "默认开启，仅桌面端可用。开启后在本机 127.0.0.1 自动运行本地协议服务，供外部 AI 工具安全读写公共与私人笔记。";
  }

  private aiBridgeDefinitions(): SettingDefinition[] {
    const definitions: SettingDefinition[] = [
      {
        name: "启用本地 AI 桥接服务",
        desc: this.aiBridgeStatusDescription(),
        aliases: ["AI", "MCP", "AGENTS.md", "aiBridgeEnabled"],
        render: (setting) => this.addAiBridgeToggle(setting, "aiBridgeEnabled")
      },
      {
        name: "允许 AI 执行写操作与同步",
        desc: "允许通过本地桥接修改作者归属、编辑私人笔记、将私人草稿发布到公共库以及触发安全同步。关闭后仅允许只读查询。",
        aliases: ["aiBridgeAllowWrite", "AI 写权限"],
        render: (setting) => this.addAiBridgeToggle(setting, "aiBridgeAllowWrite")
      },
      {
        name: "允许 AI 管理私人笔记",
        desc: `默认开启。开启后，本地桥接允许读写与发布“${PRIVATE_FOLDER}/”目录内的笔记；关闭时私人笔记对 AI 完全不可见。`,
        aliases: ["aiBridgeAllowPrivateNotes", "私人笔记 AI"],
        render: (setting) => this.addAiBridgeToggle(setting, "aiBridgeAllowPrivateNotes")
      },
      {
        name: "Agent 公共规范",
        desc: `编辑保存在 ${AGENTS_RULES_PATH} 并随团队同步的公共 Agent 规范；插件会自动写入本机 ${AGENTS_GUIDE_PATH} 的托管区块，区块外可保留个人规范。`,
        aliases: ["AGENTS.md", "agents-rules", "Agent 公共规范"],
        render: (setting) => this.addAgentsRulesEntry(setting)
      },
      {
        name: "生成知识库 AI 规范与目录级配置",
        desc: "重新生成本地 AI 规范文件与目录级桥接配置。",
        aliases: ["AI 规范", "生成桥接配置"],
        render: (setting) => this.addGenerateAiWorkspaceAction(setting)
      }
    ];
    return definitions;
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
    this.addAiBridgeToggle(
      new Setting(container).setName("启用本地 AI 桥接服务").setDesc(this.aiBridgeStatusDescription()),
      "aiBridgeEnabled"
    );
    this.addAiBridgeToggle(
      new Setting(container).setName("允许 AI 执行写操作与同步").setDesc("允许通过本地桥接修改作者归属、编辑私人笔记、将私人草稿发布到公共库以及触发安全同步。关闭后仅允许只读查询。"),
      "aiBridgeAllowWrite"
    );
    this.addAiBridgeToggle(
      new Setting(container).setName("允许 AI 管理私人笔记").setDesc(`默认开启。开启后，本地桥接允许读写与发布“${PRIVATE_FOLDER}/”目录内的笔记；关闭时私人笔记对 AI 完全不可见。`),
      "aiBridgeAllowPrivateNotes"
    );
    this.addAgentsRulesEntry(
      new Setting(container)
        .setName("Agent 公共规范")
        .setDesc(`编辑保存在 ${AGENTS_RULES_PATH} 并随团队同步的公共 Agent 规范；插件会自动写入本机 ${AGENTS_GUIDE_PATH} 的托管区块，区块外可保留个人规范。`)
    );
    this.addGenerateAiWorkspaceAction(
      new Setting(container)
        .setName("生成知识库 AI 规范与目录级配置")
        .setDesc("重新生成本地 AI 规范文件与目录级桥接配置。")
    );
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
    setting.setDesc("仅供负责维护团队插件配置的核心成员使用。");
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
    setting.setDesc("仅修改本机的作者显示；导出的配置字符串可同步给团队成员，不会改写 Git 历史。");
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
      desc: "通过 HTTPS 从服务器拉取或推送端到端加密的团队配置（口令仅用于本机加解密，不落盘，不上传明文）。",
      aliases: ["服务器配置", "remoteConfigUrl", "加密配置"],
      render: (setting) => this.addRemoteConfigControl(setting)
    };
  }

  private addRemoteConfigControl(setting: Setting): void {
    setting.setDesc("通过 HTTPS 从服务器拉取或推送端到端加密的团队配置（口令仅用于本机加解密，不落盘，不上传明文）。");
    setting.setClass("team-core-config-transfer");
    const urlInput = setting.controlEl.createEl("input", {
      type: "text",
      placeholder: "服务器配置地址（如 https://example.com/team-core-inbox/api/team-config）",
      cls: "team-core-config-input"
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
      cls: "team-core-config-input"
    });
    passInput.setAttr("aria-label", "团队口令");

    const pullButton = setting.controlEl.createEl("button", { text: "从服务器拉取", cls: "team-core-config-action" });
    pullButton.type = "button";
    const pushButton = setting.controlEl.createEl("button", { text: "加密推送到服务器", cls: "team-core-config-action" });
    pushButton.type = "button";

    pullButton.addEventListener("click", () => {
      void (async () => {
        pullButton.disabled = true;
        pushButton.disabled = true;
        try {
          const current = this.teamPlugin.teamCoreSettings;
          const result = await fetchRemoteTeamConfig(
            urlInput.value,
            current.gitUsername,
            current.gitPassword,
            passInput.value,
            current
          );
          this.teamPlugin.teamCoreSettings = result.settings;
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
          pushButton.disabled = false;
        }
      })();
    });

    pushButton.addEventListener("click", () => {
      void (async () => {
        pullButton.disabled = true;
        pushButton.disabled = true;
        try {
          const current = this.teamPlugin.teamCoreSettings;
          const url = urlInput.value.trim();
          const meta = await pushRemoteTeamConfig(
            url,
            current.gitUsername,
            current.gitPassword,
            passInput.value,
            current
          );
          if (current.remoteConfigUrl !== url) {
            current.remoteConfigUrl = url;
            await this.teamPlugin.saveSettings();
          }
          passInput.value = "";
          new Notice(`已在本机加密并推送团队配置到服务器${meta.etag ? `（版本 ${meta.etag}）` : ""}`);
        } catch (error) {
          new Notice(error instanceof Error ? error.message : "推送服务器配置失败", 8000);
        } finally {
          pullButton.disabled = false;
          pushButton.disabled = false;
        }
      })();
    });
  }

  private addTransferControl(transfer: Setting): void {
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
    transfer.setDesc("仅包含你的私人 WebDAV/S3 凭据，不包含团队 Git/S3 配置或同步快照。字符串未加密，请只通过可信私密渠道保存和传递。");
    transfer.setClass("team-core-config-transfer");
    const input = transfer.controlEl.createEl("input", { type: "text", placeholder: "粘贴私人笔记配置字符串", cls: "team-core-config-input" });
    input.setAttr("aria-label", "私人笔记配置字符串");
    const importButton = transfer.controlEl.createEl("button", { text: "导入私人配置", cls: "team-core-config-action" });
    importButton.type = "button";
    importButton.addEventListener("click", () => {
      try {
        this.teamPlugin.teamCoreSettings = importPrivateSettings(input.value, this.teamPlugin.teamCoreSettings);
        this.resetPrivateSyncState();
        void this.teamPlugin.saveSettings().then(() => { new Notice("私人笔记配置已导入"); this.refreshSettings(); });
      } catch (error) { new Notice(error instanceof Error ? error.message : "私人笔记配置导入失败"); }
    });
    const exportButton = transfer.controlEl.createEl("button", { text: "复制私人配置", cls: "team-core-config-action" });
    exportButton.type = "button";
    exportButton.addEventListener("click", () => void navigator.clipboard.writeText(exportPrivateSettings(this.teamPlugin.teamCoreSettings)).then(() => new Notice("私人笔记配置字符串已复制")));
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

  private async renderSharedPlugins(container: HTMLElement): Promise<void> {
    try {
      const vault = createVaultAdapter(this.app.vault.adapter);
      const [localPlugins, selected] = await Promise.all([
        listLocalCommunityPlugins(vault, this.app.vault.configDir),
        readSharedPluginIds(vault, this.app.vault.configDir)
      ]);
      const pluginsById = new Map(localPlugins.map((plugin) => [plugin.id, plugin]));
      for (const id of selected) if (!pluginsById.has(id)) pluginsById.set(id, { id, name: id });
      const plugins = [...pluginsById.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      container.empty();
      if (!plugins.length) {
        container.createEl("p", { text: "尚未发现其他已安装插件。安装插件后重新打开此设置页即可选择。", cls: "team-core-shared-plugins-empty" });
        return;
      }
      const selectedSet = new Set(selected);
      for (const plugin of plugins) {
        const local = localPlugins.some(({ id }) => id === plugin.id);
        const detail = plugin.version ? `${plugin.id} · v${plugin.version}` : local ? plugin.id : `${plugin.id} · 文件尚未同步到本机`;
        new Setting(container)
          .setName(plugin.name)
          .setDesc(detail)
          .addToggle((toggle) => {
            toggle.setValue(selectedSet.has(plugin.id));
            toggle.setTooltip(`共享 ${plugin.name}`);
            toggle.onChange(async (enabled) => {
              toggle.setDisabled(true);
              try {
                if (enabled) selectedSet.add(plugin.id);
                else selectedSet.delete(plugin.id);
                await this.teamPlugin.coordinator.setSharedPluginIds([...selectedSet]);
                new Notice(enabled ? `已将 ${plugin.name} 加入团队共享` : `已将 ${plugin.name} 保留为本地插件`);
              } catch (error) {
                toggle.setValue(!enabled);
                new Notice(`共享插件设置失败：${error instanceof Error ? error.message : String(error)}`, 10_000);
              } finally {
                toggle.setDisabled(false);
              }
            });
          });
      }
    } catch (error) {
      container.empty();
      container.createEl("p", { text: `无法读取共享插件白名单：${error instanceof Error ? error.message : String(error)}`, cls: "team-core-shared-plugins-error" });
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
      component.onChange(async (value) => {
        if (this.teamPlugin.teamCoreSettings[key] === value) return;
        this.teamPlugin.teamCoreSettings[key] = value;
        this.resetPrivateSyncState();
        await this.teamPlugin.saveSettings();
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
    const idleDesc = "任意公共或私人修改都会重置倒计时。到时有本地修改时执行完整双向同步；没有本地修改时仅拉取远端更新。手动同步不等待。";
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
        this.teamPlugin.teamCoreSettings.privateSyncEnabled = enabled;
        this.resetPrivateSyncState();
        await this.teamPlugin.saveSettings();
        this.refreshSettings();
      });
    });
  }

  private addPrivateFollowToggle(setting: Setting): void {
    setting.addToggle((component) => {
      component.setValue(this.teamPlugin.teamCoreSettings.privateSyncWithTeam);
      component.onChange(async (enabled) => {
        this.teamPlugin.teamCoreSettings.privateSyncWithTeam = enabled;
        await this.teamPlugin.saveSettings();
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
        this.teamPlugin.teamCoreSettings.privateSyncProvider = provider;
        this.resetPrivateSyncState();
        await this.teamPlugin.saveSettings();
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

  private resetPrivateSyncState(): void {
    this.teamPlugin.teamCoreSettings.privateSyncState = { version: 1, entries: {} };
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
