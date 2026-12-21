<h1 align="center">Oldeng Team Core</h1>

<div align="center">

面向小型团队的 Obsidian 知识库同步插件

[![Obsidian 下载量](https://img.shields.io/badge/dynamic/json?logo=obsidian&color=%23483699&label=Obsidian%20下载量&query=%24%5B%22team-core%22%5D.downloads&url=https%3A%2F%2Fraw.githubusercontent.com%2Fobsidianmd%2Fobsidian-releases%2Fmaster%2Fcommunity-plugin-stats.json)](https://obsidian.md/plugins?id=team-core)
[![最新版本](https://img.shields.io/github/v/release/ZheWana/OldengTeamCore?label=最新版本)](https://github.com/ZheWana/OldengTeamCore/releases/latest)
[![CI](https://github.com/ZheWana/OldengTeamCore/actions/workflows/ci.yml/badge.svg)](https://github.com/ZheWana/OldengTeamCore/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/github/license/ZheWana/OldengTeamCore)](./LICENSE)

中文 | [English](./README_EN.md)

</div>

Oldeng Team Core 使用 Git 同步公共 Markdown 笔记与团队插件配置，使用 S3 兼容存储或 WebDAV 同步公共附件。桌面端和移动端都能同步笔记、查看历史、解决冲突和恢复文件。

> [!IMPORTANT]
> **AI 开发声明**
>
> 本插件完全由 AI 开发，包括源代码、测试、文档和自动化工作流。人类负责提出需求、产品决策、部署授权和验收测试。

## 快速开始

**第一次为团队建库？** 先按[服务器搭建与首次建库指南](docs/guide/server-setup.md)准备私有 Git 仓库和 S3 或 WebDAV 附件存储。管理员从空仓库初始化一次，其他成员再导入。在线加密配置服务可选，也可以手动填写连接参数。

### 方式一：让 AI 一句话帮你装好（推荐）

如果你正在使用 Antigravity、Claude Code、Cursor、OpenCode 等 AI 助手，直接把下面这段提示词复制发给它（把 `<你的知识库路径>` 换成你的 Obsidian Vault 本地路径即可）：

```text
请帮我在 Obsidian 知识库 `<你的知识库路径>` 中安装最新版本的 Oldeng Team Core 插件：
1. 从 https://github.com/ZheWana/OldengTeamCore/releases/latest 下载 main.js、manifest.json、styles.css 三个文件；
2. 放到 `<你的知识库路径>/.obsidian/plugins/team-core/` 目录中（目录不存在则自动创建）；
3. 检查 `<你的知识库路径>/.obsidian/community-plugins.json`，如果还没有 `"team-core"` 就把它加进去以默认启用；
4. 完成后告诉我接下来如何在 Obsidian 插件设置里填入个人 username 并拉取团队加密配置。
```

### 方式二：手动安装

1. 打开 Obsidian 的 **设置 → 第三方插件 → 浏览**。
2. 搜索 **Oldeng Team Core**，安装并启用。
3. 打开 **设置 → Oldeng Team Core**，在最顶部的 **个人身份与快速配置** 中：
   - **服务器加密配置**：填写个人 Git `username`、团队密码、服务器配置地址与团队口令，点击 **从服务器拉取**；
   - **或离线导入**：在 **配置字符串** 粘贴管理员提供的 `tc1.` 字符串并点击 **导入配置**，再确认 **个人 `username`** 已填写。
4. 使用独立 Git 凭据的成员在导入配置后填回自己的密码或令牌。在空白库里点 **导入远端**（或执行命令 **Oldeng Team Core：从远端知识库导入**）。如果提示重置本地知识库，先取消并核对当前库。

日常使用不需要反复打开命令面板。点击 Obsidian 右下角的 Team Core 状态栏即可执行双向同步；自动同步默认关闭，可以在设置中自行启用。

> [!WARNING]
> **立即同步是双向同步，少量删除可能没有确认框。** 误删或改坏了以前同步过的公共笔记，先别同步。在命令面板执行 **打开本地修改**，找到那一篇点 **撤销 → 撤销修改**，恢复上次同步的版本。如果已有删除确认框，点 **撤回删除** 后还需在底部确认恢复，未选中的删除会继续同步。从未同步过的新文件请查回收站或备份。

无法通过社区插件安装时，也可以从 [GitHub Releases](https://github.com/ZheWana/OldengTeamCore/releases) 下载同一版本的 `main.js`、`manifest.json` 和 `styles.css`，放入：

```text
<Vault>/.obsidian/plugins/team-core/
```

## 核心能力

### 笔记同步

- 通过标准 Git Smart HTTP 批量提交、拉取、合并和推送 Markdown 文件。
- 在「编辑与视图 → 正文段间距」选择默认、舒适或宽松，仅调整本机显示，不改写笔记。
- 遇到非快进推送时执行有限次数的重新拉取与合并，绝不自动强制推送。
- 桌面端状态栏和移动端弹窗显示同步阶段、当前项和数值进度。
- 提供明确的初始化、远端导入、本地重置和远端测试清理入口。

### 附件同步

- `assets/` 不进入 Git，公共附件以 `tc-sha256-<sha256>.<扩展名>` 上传到团队 S3 或 WebDAV。
- Git 只追踪 `.team/assets-manifest.json`，并且仅在对象上传成功后提交清单；无历史遗留追踪附件时，状态扫描自动跳过 `assets/` 以提升大库速度。
- 默认开启 **按需下载附件**（打开笔记时再拉取缺失图片），也可在插件设置中点 **下载全部附件**。
- 大于 2 MiB 的公共附件按 2 MiB 分片下载，最多并发请求 3 片，按顺序写入临时文件，SHA-256 校验通过后再安装。
- 提供附件审计、孤立附件清理和既有附件规范化工具。
- `assets/`、`私人笔记/assets/` 和本机 `AGENTS.md` 会从 Obsidian 文件列表中隐藏。

### 团队看板与历史

- 团队看板展示本地文章数、本地附件数、年度提交墙和文档作者分布。
- “本周最新更新”按本地 Markdown 保存时间展示，支持 `置顶-` 文章、分页和刷新。
- 独立提交历史页支持按文件路径搜索和分页加载。
- 打开笔记时，标题旁以原排版显示作者（初始批量导入未编辑文档自动标记为 `待认领`），鼠标悬停点击即可快速认领或修改作者归属。
- Git 作者显示名称可以映射为团队常用名称，不会改写 Git 历史。

### AI 协作与安全护栏

- **权限与模型**：桌面端默认开启「启用本地 AI 桥接服务」「允许 AI 执行写操作与同步」和「允许 AI 管理私人笔记」。接入的客户端可通过插件读取私人草稿；写入私人区需同时开启后两项。行内修改建议需确认，直接写入工具不一定有预览。客户端自身的文件权限另行管理。
- **本机 CLI 流式直连**：也可以用本机命令行客户端在编辑器或阅读器里流式问答。本机运行的是客户端，所选模型可能在云端，选文、对话上下文或框选截图可能会发给模型服务。
- **本地 MCP 桥接与原生行内 AI 协作（仅桌面端、默认开启）**：优先监听本机 `127.0.0.1:27124`（冲突时顺延），随机令牌保存在本机配置目录中，并自动维护 `.mcp.json`、`mcp-stdio.mjs` 与支持重载自动重连的 `watch-events.mjs`。提供 **25 个 MCP 工具**覆盖公共/私人笔记读写、分段读取、全文检索、目录树、保双链移动、回收站删除、作者归属、单文件安全撤回、只读历史、受控同步与 `import_attachment` 内容寻址附件导入；支持在编辑器与阅读器内直接展开原生协作卡片（多轮历史对照追问、交互式 HTML/SVG/Canvas 绘图、原生统一 Diff 审核、阅读器划词/扫描 PDF 框选问 AI 并一键存为批注，以及从批注交由 AI 整理长文）。
- **团队 AI 规范托管**：在设置页维护随团队同步的 `.team/agents-rules.md`，插件自动写入本机 `AGENTS.md` 托管区块（不进 Git、保留区块外个人规范）。
- **多层硬护栏**：自动安装 `.git/hooks/{pre-commit, pre-push, reference-transaction}` 拦截外部 Git CLI 写入并输出改走 MCP/插件的指引；公共区 MCP 写入内置图片链接实时校验、防截断护栏与 60 秒 15 次防暴走熔断（`私人笔记/` 起草与发布草稿免受熔断限制）；同步前自动拦截损坏的 `.team/*.json`、跨区私链、凭据泄露、普通目录原始图片、临时垃圾与超大二进制文件；远端重置/初始化操作前置校验管理员权限。

### 浏览器网页剪藏扩展（OldengClipper）

仓库内置零依赖 Chrome / Edge 扩展 **OldengClipper**（[`clipper-extension/`](./clipper-extension)），已上架官方扩展商店，同时每个版本也在 [GitHub Releases](https://github.com/ZheWana/OldengTeamCore/releases) 提供 `OldengClipper-<version>.zip` 离线包：

1. **商店一键安装（推荐）**：[Chrome Web Store](https://chromewebstore.google.com/detail/oldengclipper/hdpfhfpeneaefdeidilefmhcmpmgflcm?hl=zh-CN) ｜ [Microsoft Edge 加载项商店](https://microsoftedge.microsoft.com/addons/detail/oldengclipper/apendbfmgilboipamdkpikldclilikjg?hl=zh-cn)（离线包安装：解压 zip 后在 `chrome://extensions` 或 `edge://extensions` 开启 **开发者模式**，点击 **加载已解压的扩展程序** 选择目录）。
2. 保持桌面端 Obsidian 打开，点击浏览器工具栏的蓝色黑曜石图标即可**零配置直连本机知识库**（无需复制配对码，同时拒绝普通网页跨站访问）。
3. **核心能力**：实时模糊搜索知识库公共/私人目录树；后台无 CORS 直抓防盗链图片进内容寻址 `assets/tc-sha256-*`；内置 **22 套国内外站点适配器**（公众号、知乎专栏/回答、CSDN、博客园、掘金、思否、开源中国、极客时间、阿里云/腾讯云、B 站视频/专栏、YouTube、小黑盒、小红书、少数派、豆瓣、GitHub、Stack Overflow、Medium/Substack、Dev.to 与主流个人博客）；支持 **豆瓣读书页一键建书籍卡**（自动按私人/公共分流至 `私人笔记/书库` 或 `书库` 并提取豆瓣评分/ISBN/封面）、**浏览器右键菜单一键静默剪藏（整页/选区）**、8 种 LaTeX 数学公式无损还原、原文发布时间 `published_at` 提取、B 站/YouTube 响应式 `iframe` 嵌入式播放，以及**顺手将文章链接插入任意看板或笔记指定标题下**。隐私说明见 [`clipper-extension/PRIVACY.md`](./clipper-extension/PRIVACY.md)。

### 读书笔记与共读书房（EPUB + PDF 跨端一站式阅读）

- **阅读记录**：在 `私人笔记/阅读记录.md` 查看全库进度和时长。旧记录自动迁入，私人同步逐书合并，分享书卡时进度仍留在私人区。
- **先读再收录**：桌面书架点「临时阅读」即可打开本机 PDF / EPUB，临时进度只存本机。需要保留时点「收录到书架」，库外文件会复制到私人书架。Windows 还可注册右键菜单。
- **私人书架与公共书架**：零 Dataview 实时扫描全库 `type: book` 书籍卡，支持「全部 / 私人书架 / 公共书架」切换、封面墙/表格双视图、右键安全删除书籍（仅清理孤立附件并安全保留已有批注与长文）与一键双向迁移；支持整页拖入 `.epub`/`.pdf` 自动解析元数据/内嵌封面并自动联网补全豆瓣/公开书目（含版次保留、ISBN 与豆瓣评分）；导入前执行真实 EPUB/PDF 结构校验与书名防误拖确认。
- **纯 Web EPUB + PDF 一站式阅读器（桌面 + 手机）**：零 Node API，复用 Obsidian 内置 `loadPdfJs()`；支持最近 2 本书 LRU 热缓存与桌面端大书磁盘直读实现毫秒级秒开；移动端默认全屏沉浸正文 + 底部 5 键大拇指栏；内置 **4 色护眼纸色（纯白 / 暖黄 / 淡绿 / OLED 纯黑）**、胶囊排版面板、**书内全文搜索（`目录 | 搜本书`）**、**累计阅读时长统计**与**「上次读到这里」一键回跳**；PDF 支持 `Ctrl+滚轮` 缩放与缩放记忆、一键自动切白边与 0px 无缝衔接；EPUB/PDF 支持双击跨行选整句与移动端全场景软键盘避让。
- **纯 Markdown 划线批注与团队共读**：默认落盘私人目录，支持阅读器抽屉 / 书架右键 / 批注笔记顶栏三入口一键共享（私人书卡可一键连带共享）；开启全队共读时，他人划线以克制的细虚线下划线呈现，同句想法聚合成句末计数气泡、点击即可查看讨论或顺手回复；笔记抽屉支持「我的笔记 | 团队共读」双 Tab 按章节分组；写想法内置 CodeMirror 6 编辑器（支持 `[[双链]]`/`#标签` 补全、`Enter` 保存/`Shift+Enter` 换行）；Live Preview 自动将定位注释渲染为彩色「回到原文 ↗」徽章，PDF 区域框选自动裁剪高清 PNG 嵌入批注；支持「从批注一键起草长文」与看板书籍卡片可视化阅读进度条联动。

### 端到端加密配置与灵感拉取

- **服务器加密配置**：用个人用户名和团队密码经 HTTPS 登录配置服务。另设的团队口令仅在本机用于加解密配置包（`PBKDF2-SHA256 + AES-256-GCM`）。能解密配置包的成员可以看到其中的共享凭据。
- **可配置灵感收件箱**：若部署了伴随服务（如 QQ 机器人信箱），插件会在启动、每 5 分钟、切回窗口、手动同步及命令面板触发时自动拉取新灵感。支持在设置中选择 `私人笔记/` 下的任意目标笔记并自动扫描其看板列或标题：普通笔记按 Callout 追加到指定标题下或文末，看板文件自动按卡片格式插入选定列并保留看板配置块。

### 知识库导图、大纲导图撰文与 Markdown 看板

- **大纲导图撰文（Markdown 双向无损）**：任意 `.md` 笔记均可通过顶栏图标或右键菜单一键切入大纲思维导图视图，按「先搭标题大纲 + 挂截图排顺序 → 切回 Markdown 撰文」的流程高效写教程。支持 XMind 风格全键盘操作（`Enter` 同级、`Tab` 子级、`Space` / 直接打字含中文输入法原地编辑、`Shift+Enter` 写正文、`Ctrl+V` 光标处贴图并自动派生下级图片节点、`Alt+方向键` 调顺序与升降级、`/` 锚定折叠展开、`Ctrl+E` 切回 Markdown），内置左上角随状态切换的「搓招表」HUD 与高清 SVG 导出。
- **知识库导图**：内置原生 SVG 思维导图视图，支持鼠标中心缩放、60fps 平移、实时搜索定位、右键聚焦任意专题目录分支、一键切换是否显示 `私人笔记/`，并支持方向键/`Space`/`Enter`/`0` 键盘导航。
- **Markdown 看板视图**：基于纯 Markdown 文件（兼容 `kanban-plugin:` 与 `team-core-board:` frontmatter），支持 **看板（Board）/ 列表（List）/ 表格（Table）** 三种形态一键切换与「以 Markdown 原文打开」；内置跨列拖拽、可调列宽、原生 Obsidian Live Preview 卡片编辑弹窗（`Ctrl+N` 快速新建、防外部同步覆盖）、`#标签` 筛选、关联多篇笔记的任务/字数进度条、归档已完成卡片与一键转为独立笔记。
- **单步 `[[` 新建与统一 Git Diff**：输入 `[[` 且当前库无匹配笔记时提供「新建并引用」一步建文，目录链接后二次按 `Tab` 可展开子目录路径；本地修改与提交历史视图支持无闪烁原地刷新与 GitHub 风格双栏行号统一 Diff 弹窗。

### 公共插件

- 通过插件内的白名单界面选择需要共享的社区插件目录。
- 同步所选插件的 `main.js`、`manifest.json`、`styles.css`、`data.json` 和其他目录内容。
- 同步公共插件的启用状态，同时保留每位成员自己的插件与启用状态。
- 公共插件发生变化后显示必须确认的重启弹窗，桌面端可直接重启 Obsidian。

### 冲突与诊断

- 内置三方冲突编辑器，可选择本地版本、远端版本、自定义结果或删除文件。
- 冲突解决后生成标准双父提交，再继续正常同步。
- 诊断系统保留最近 800 条脱敏日志，记录同步阶段和附件传输边界。
- 诊断报告导出到 `私人笔记/`，不进团队 Git；启用私人同步后，导出的 JSON 也会同步到个人网盘。

## 工作原理

```text
Obsidian Vault
  └─ Oldeng Team Core
      ├─ 公共正文 / 团队插件配置 / 附件清单 ── 团队 Git
      ├─ assets/ ─────────────────────────── 团队 S3 或 WebDAV
      └─ 私人笔记/ ───────────────────────── 默认本机，可选个人 S3 或 WebDAV
```

附件变更遵循固定顺序：

```text
扫描并计算 SHA-256
  → 确认附件对象已上传
  → 更新附件清单
  → 提交 Markdown 与清单
  → 推送 Git
```

这样可以避免 Git 提交引用尚未上传的附件对象。普通同步是增量同步，已存在且哈希一致的附件不会重复上传。

## 私人笔记

根目录下的 `私人笔记/` 及其附件不进入团队 Git 和公共附件存储，默认仅存本机。若需多端同步，在 **私人笔记多端同步** 中配置自己的 S3 或 WebDAV。名称相似的 `私人笔记备份/` 仍属于公共同步范围。

在公共区域与私人笔记之间移动 Markdown 时，插件会迁移该笔记独占引用的附件并重写链接。如果附件仍被其他笔记引用，则保留共享副本，避免破坏其他文档。

> [!NOTE]
> 已经同步到公共区的内容，移回私人区也不能清除 Git 历史或收回队友已下载的副本。

## 同步与恢复边界

日常同步先检查团队远端。没有变化时跳过重复拉取和推送；离线时已提交但未推送的修改，重启后仍会显示为本地修改。手动操作按顺序执行，自动同步遇忙会等到下一个空闲时段。

开启联合同步后，公共和私人结果分别记录。例如 **公共已同步 · 私人离线** 表示团队更新已完成，只需在个人网盘恢复后点 **同步私人笔记**。单独同步私人笔记也不会清除公共冲突。中断后先让插件恢复；若提示文件又有修改或恢复记录不匹配，请先把改动备份到库外。

| 场景 | 应使用的操作 | 对远端的影响 |
|---|---|---|
| 正常新增、编辑或主动删除文章 | 点击右下角状态栏立即同步 | 推送本地修改与删除 |
| 误删已同步过的公共笔记，删除尚未同步 | 打开本地修改 → 撤销 → 撤销修改 | 无，只恢复该文件 |
| 删除已同步 | 打开提交历史，找维护者从删除前的版本恢复 | 恢复后再同步 |
| 需要重建本机公共库 | 备份到库外，确认弹窗写明保留私人笔记和同步记录，再用「重置本地并重新同步」 | 不修改远端 |
| 普通内容冲突 | 使用内置冲突编辑器 | 解决后新增合并提交 |
| 测试环境需要清空远端 | 测试：清空远端 Git 与公共附件 | 删除远端 Git `main` 和托管的公共附件 |

**重置本地并重新同步** 只重建公共内容和 Git 元数据。公共初始化、导入和重置均保留私人文件、同步记录和个人网盘内容。「随公共知识库一并同步」只用于日常同步。只有单独确认 **重置私人笔记并重新同步** 才会用网盘版本覆盖本机私人改动、删除本机独有的私人文件。

**仍在使用 0.3.1？** 该版本的公共重置可能连带重置私人笔记。先把未同步文件备份到库外，关闭「随公共知识库一并同步」再操作。不要反复切换私人同步总开关，旧版会清除同步记录。

远端清理仅用于已备份的测试环境。Git 和公共附件的删除可能只有一部分成功。

## 配置与安全

运行插件需要：

- Obsidian `1.12.3` 或更高版本；
- 支持 Basic Auth 的标准 Git Smart HTTP 仓库；
- 私有的 S3 兼容 Bucket 或团队 WebDAV 目录；
- 对同一 Git 仓库和附件存储位置具有权限的团队成员。

`tc1.` 团队配置串包含 Git 密码、S3 / WebDAV 凭据和作者显示映射。导入会保留本机用户名和自动同步开关，但会带入配置里的团队密码。`tcp1.` 私人配置串包含个人网盘凭据和「随公共知识库一并同步」的选择。两种字符串都只是压缩编码，**没有加密**，请按密码保管。

同步会访问配置的 Git 和附件存储，私人同步另连个人网盘。其他网络请求可能包括团队配置、灵感收件箱和书目补全（用书名或 ISBN 查询豆瓣、Open Library、Google Books 等）。AI 客户端的联网行为取决于其自身配置。插件不含遥测或广告，Team Core 自身凭据保存在本机 `.obsidian/plugins/team-core/data.json`，不由插件提交到团队 Git。

## 开发

```bash
npm install
npm run dev
npm run check
npm run docs:check
```

生产构建位于 `dist/`。`npm run check` 包含构建、TypeScript 类型检查、Vitest、ESLint、Stylelint 和 Obsidian 插件校验。

`npm run docs:check` 构建使用指南，检查内部链接、锚点、图片、公开页面、搜索索引和发布文档。发版时同步更新根目录和站点的更新日志及 `.github/release-notes/<版本>.md`。推送与 `manifest.json` 完全一致且不带 `v` 前缀的标签后，GitHub Actions 会验证并发布 `main.js`、`manifest.json` 和 `styles.css`。

完整更新记录见 [CHANGELOG.md](./CHANGELOG.md)。参与开发前请阅读 [CONTRIBUTING.md](./CONTRIBUTING.md)，安全问题请参阅 [SECURITY.md](./SECURITY.md)。

## 致谢与参考

- 内置的 Markdown 看板功能参考并兼容了开源项目 [obsidian-kanban](https://github.com/community-archive/obsidian-kanban)（MIT License）的 Markdown 看板格式与交互理念，采用零外部依赖的 TypeScript 重新实现，并与本插件的私人笔记及灵感收件箱深度整合。

## 许可证

[MIT](./LICENSE) © 2026 ZheWana
