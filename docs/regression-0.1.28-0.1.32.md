# 0.1.28–0.1.32 回归测试

源码自动化与桌面实机是两层独立验证。`npm run check` 不会启动 Obsidian、安装插件或发起真实团队同步；它只执行构建、类型检查、Vitest 和 lint。通过源码测试不代表对应实机用例已经通过。

## Windows 桌面复跑

需要 Windows、Node.js 22+（内置 `WebSocket`）、本机 Obsidian（基线 **1.15.1**）和启用扩展桌面的副屏。桌面入口默认不启动；仅在可以接受弹出测试窗口时传 `--allow-desktop`。启动器为隔离 profile 预设副屏坐标，未检测到可用副屏则停止，不主动将窗口拉到前台。Obsidian 自身的启动和弹窗仍可能改变焦点；不能接受打扰时只运行 `npm run check`。构建后可逐条执行（报告路径需尚不存在）：

```powershell
npm run build
npm run e2e:move -- --allow-desktop --storage webdav --report .e2e-reports/move-webdav.json
npm run e2e:move -- --allow-desktop --storage s3 --report .e2e-reports/move-s3.json
npm run e2e:inbox -- --allow-desktop --report .e2e-reports/inbox.json
npm run e2e:remote-config -- --allow-desktop --report .e2e-reports/remote-config.json
npm run e2e:mcp -- --allow-desktop --report .e2e-reports/mcp.json
npm run e2e:views -- --allow-desktop --report .e2e-reports/views.json
npm run e2e:sync -- --allow-desktop --report .e2e-reports/sync.json
npm run e2e:clipper -- --allow-desktop --report .e2e-reports/clipper.json
```

- `e2e:move` 默认运行 `base`、`links`、`transport`、`workflow`、`settings`、`recovery`、`popout`、`nativeFailures`。每组启动独立进程和临时 Vault，避免跨组污染或触发 MCP 的正常写入额度。可用 `--suite transport --case large` 等参数缩小范围；`--pointer-drag` 是额外的坐标拖放路径，默认走 Obsidian 文件树原生 DOM 事件。
- `e2e:inbox` 使用本地 HTTP fixture，验证真实 Obsidian 启动拉取和手动命令、看板分流、落盘后 ACK、403/503/坏 JSON、并发拉取、ACK 503 或断线后的同 ID 重投、写入失败时不发 ACK，以及 ACK 失败后看板原生编辑、切换目标和插件重载不重复写入；另覆盖可见/隐藏窗口轮询、focus 与同步触发的 15 秒合并，以及设置页看板列扫描、保存和越界路径回退。真实 QQ 服务不在本地 fixture 覆盖范围内。
- `e2e:sync` 需要系统 Git（含 `git http-backend`）。只在本机生成的 Git 与 WebDAV fixture 上验证推拉、权限、护栏、恢复、清理顺序、作者登记和旧设置迁移。加 `--author-only` 只运行作者场景及所需的初始化和历史记录用例。
- `e2e:mcp` 在隔离 Obsidian 中通过 stdio 逐项执行 18 个工具，并用本地 HTTP 请求验证 Bearer 认证、JSON-RPC 错误/通知、请求体上限和 Clipper 来源校验；不会访问正式服务。
- `e2e:clipper` 加载仓库里原样的 MV3 扩展，使用独立的无头 Chromium profile，不打开日常浏览器；支持 `--chromium EXE` 或 `TEAM_CORE_CHROMIUM_EXE`，也可自动发现本机 Playwright Chromium。只访问本地网页和当前测试 Vault 的桥接端口，不验证工具栏弹出外壳或外部站点兼容性。
- 桌面入口均支持 `--obsidian EXE`（或环境变量 `TEAM_CORE_OBSIDIAN_EXE`）、`--temp-root DIR`（必须已存在）、`--keep` 和 `--help`。移动入口额外支持 `--fixture-port PORT`，默认让系统分配空闲端口；fixture 仅绑定 `127.0.0.1`，不支持填写真实服务地址。
- runner 只把当前 `dist` 复制到随机生成的 `TestVault`；默认删除该 Vault 和隔离 profile。不会导入现有 profile、打开 `OldengVault` 或更改它的信任状态。请串行运行实机套件，避免多个窗口争用焦点；不要在跑测试时操作测试窗口。
- JSON 报告记录每项耗时、断言错误、最终 Markdown、请求方法/状态/Range、通知、控制台警告与运行时异常。全量移动报告按组保存诊断。用例失败、空选择、运行时异常或清理异常都会返回非零退出码。报告含 fixture 内容，仅保存到测试产物目录。

## 2026-12-13 评审后定向复测

Windows Obsidian **1.15.1**，左侧副屏、隔离 profile、临时 `TestVault`，仅使用本地 fixture。以下是本轮实际执行结果，均为零运行时异常、零控制台消息。移动场景已按新行为调整，不能与评审前的 166 项相加或逐项等同。

| 桌面套件 | 结果 | 报告（`.e2e-reports/`） |
| --- | --- | --- |
| 作者及前置用例 | 5/5 | `review-author-1.json` |
| Inbox | 14/14 | `review-inbox-1.json` |
| 移动附件（本地 WebDAV） | 52/52 | `review-move-webdav-1.json` |
| 移动附件（本地 S3） | 52/52 | `review-move-s3-1.json` |

- **作者**：检查 `::after` 的实际渲染内容；指针分别点击作者和标题，验证认领、恢复默认、原生标题追加文字后文件名精确为 `Public renamed.md`，正文未变。
- **公共笔记移动**：官方 `rename` 事件在按需模式下修复跨深度移动后未缓存的清单相对链接。单文件、文件夹、多选、MCP、剪切粘贴、原生移动命令和弹出窗口均检查目标及对象请求。`*-fail` / `*-404` 表示对象不可用的配置，预期移动成功且该对象请求数为零；不再要求公共移动先下载。已缓存链接仍验证原生解析，混合笔记验证宽度、代码示例和普通链接、反链。
- **移入私人笔记**：原生移动先完成，随后补拉缺失或损坏的附件，核对私有副本字节和链接。故障用例覆盖 403、404、503、断线、校验、分片、回滚、原路径被占、下载期间编辑或再次移动、重试复用。原先依赖私有拦截器的移动前等待断言已退出。
- **Inbox**：fixture 收到 ACK 时核对目标文件和 `data.json` 待确认哈希；覆盖 503、断线、插件重载、切换目标、原生看板编辑。没有批量改写旧笔记。
- **大纲**：按评审 #196 保留现有代际保护。串行读取会让新文件等待挂起的旧读取，与现有交叉读取验收条件冲突。本轮未复跑视图套件。

源码自动化单独计：`npm run check` 通过，13 个文件、**209/209** 项，含构建、类型检查、ESLint、Stylelint、Obsidian lint。测试数变化来自移除私有移动拦截器用例及增加链接修复、回执落盘失败、账号/服务隔离和保留上限测试。

## 评审前基线（历史结果）

- 本轮所有桌面套件均在 Windows Obsidian 1.15.1 的隔离 profile、临时 `TestVault` 和左侧副屏运行，无运行时异常或控制台警告。唯一用例累计 **166/166**：移动 WebDAV 52、移动 S3 52、Inbox 14、MCP 9、远程配置 7、同步/Git 17、视图 10、Clipper 5。另以 CDP 原生指针拖放方式复跑 WebDAV 和 S3 workflow 各 12/12；这些是相同移动场景的输入方式复核，不重复计入唯一用例。源码 `npm run check` 为 13 个测试文件、211 项测试。

| 补测 | 报告 | 结果 |
| --- | --- | --- |
| Inbox 拉取与设置页 | `.e2e-reports/all-boundaries-inbox-final-2026-12-10.json` | 14/14。ACK 故障重投防重；定时、focus、同步触发与防抖；看板列/反馈列识别保存和越界路径回退 |
| MCP stdio 与 HTTP 桥接 | `.e2e-reports/all-boundaries-mcp-complete-2026-12-10.json` | 9/9。18 个工具、读写权限、私有同步、写入模式、路径护栏、附件去重、发布冲突；HTTP 认证、JSON-RPC、CORS 来源和请求体上限 |
| WebDAV / S3 指针拖放 | `.e2e-reports/all-boundaries-move-pointer-webdav-2026-12-10.json`、`.e2e-reports/all-boundaries-move-pointer-s3-2026-12-10.json` | 两种存储各 12/12；CDP 指针拖放复核 workflow，与移动矩阵用例重叠，不另计唯一用例 |
| Clipper MV3 | `.e2e-reports/all-boundaries-clipper-2026-12-10.json` | 5/5。选区、私有剪藏、图片落盘与去重、公共剪藏插入指定章节、桥接断开与恢复 |
| 同步、Git guard、冲突编辑器、管理员、作者及设置 | `.e2e-reports/all-boundaries-sync-ui-final7-2026-12-10.json` | 17/17：凭据和私有链接拦截、HTTP 503 恢复、空闲拉取、待认领作者徽标真实点击/认领/恢复、双文件冲突导航与逐文件解决、提交历史文件筛选与详情展开、文件作者管理和标题快捷作者弹窗、权限拒绝及仅清理托管对象、作者重命名、设置高级入口与危险操作取消；运行时异常和控制台警告均为 0 |
| 视图与工具菜单 | `.e2e-reports/all-boundaries-views-retry-2026-12-10.json` | 10/10。Board/List/Table、跨列拖放、导图、大纲异步加载/导出/粘贴，以及工具菜单模糊搜索 |

## 已发现问题

1. **Inbox 确认失败提示和重投防重。** 先写笔记，再把服务、账号和消息 ID 的组合哈希写入插件本机 `data.json`，最后发 ACK。保留全部待确认项和最近 200 条已确认项，不扫描私人笔记。ACK 503 或断线后重投仅补确认；笔记已写入但回执未落盘时不 ACK，此窗口内重试仍可能重复收录。原始复现见 `.e2e-reports/inbox-ack.json`，本轮验证见 `review-inbox-1.json`。
2. **已修复大纲导图加载期间导出不完整 SVG及迟到读取覆盖。** 首次加载和切换文件时禁用导出，读取完成后仅在文件身份和加载代际仍有效时启用并更新视图；旧文件读取晚于新文件完成、或视图关闭后的结果会被丢弃。最终验证见 `.e2e-reports/views-boundary-final.json`。
3. **已修复初始化后的作者缓存竞态。** 首次初始化远端后，作者服务可能在 Git 建立前缓存空历史，导致公共笔记不显示“待认领”徽标；现在同步状态首次进入 `synced` 时会失效作者缓存并刷新标题。桌面最终验证见 `.e2e-reports/all-boundaries-sync-ui-final7-2026-12-10.json`。
4. **此前已修复并复测：** 冷 Vault 没有 `assets/` 时，首个分片下载无法落盘；Inbox 未识别 `team-core-board` 看板标识。

未计为产品缺陷：同步首跑等待公共配置确认弹窗、Clipper 首跑漏触发目标输入事件、裸 Git 默认保护当前分支。修正测试操作或仅调整临时远端后通过。

## 版本覆盖矩阵

“有实机入口”表示可运行该行列出的场景，具体通过项以本机 JSON 报告为准，不等于整行功能覆盖完成。

| 版本 / 功能 | 当前可执行覆盖 | 仍须验证的场景 |
| --- | --- | --- |
| 0.1.28 命令、快速配置、作者展示 | 隔离桌面验证工具菜单模糊搜索；Inbox 实机执行已注册命令；同步实机覆盖 Git 作者展示、待认领徽标与 ARIA 描述、真实点击后的快捷作者弹窗、文件作者管理和作者重命名 | 移动端 |
| 0.1.28 附件和大型 Vault | 移动实机：按需下载、缓存复用、去重、大附件校验和分片；`performance.test.ts` 直接验证空任务、非正 limit、4 路上传并发上限和任务不重复执行 | 真实下载全部、数万文件和 Android 内存 |
| 0.1.28 加密远程配置 | 真设置页拉取与推送、错误口令、坏密文、403、失败时配置保持；`remote-config.test.ts` | 生产服务兼容性不在本地 fixture 覆盖范围内 |
| 0.1.28 MCP、AI 规则与安全闸门 | 18 个 MCP 工具实机逐项执行；本机 HTTP 桥接认证/协议/CORS/请求上限；本地 Git 推拉、`pre-commit`/`pre-push`/`reference-transaction` 拦截、`reset`/`merge` 引用更新回归、凭据和私有链接拦截、503 恢复；同步冲突编辑器取消、双文件逐项解决及合并推送；源码覆盖多文件 pull-first 中断恢复 | `git reset --hard` 的工作区副作用无法由 `reference-transaction` 在事前阻止；Android、生产服务和真实 QQ 链路仍不在本地 fixture 覆盖范围内 |
| 0.1.28 Inbox 拉取 | Inbox 实机覆盖启动、手动、服务失败、并发、落盘后 ACK、ACK 失败重投防重、原生看板编辑、目标切换/重载、定时/焦点/同步触发防抖 | 真实 QQ bot 到客户端的完整链路 |
| 0.1.29 按需缓存一致性及网络恢复 | 移动实机：403/404/503、断连、坏哈希、错 Range、第二片失败、缓存修复、重试；源码覆盖缓存缺失时按需重试和附件并发上限 | 缓存清除后启动和同步对远端对象/manifest 的影响、真实 S3 服务兼容性 |
| 0.1.29 Kanban、知识库导图、链接建议 | 视图实机：Board/List/Table、跨列拖放、原生卡片编辑、导图搜索与私有节点显示开关；移动实机覆盖链接重写 | 原生链接建议、更多导图键盘交互 |
| 0.1.29 Inbox 目标、修改/历史/Diff、设置重构 | Inbox 实机验证指定私有笔记、看板列扫描/选择/保存和越界路径回退；桌面实机覆盖本地修改 Diff、撤销确认、提交历史文件筛选/详情展开、高级设置入口和危险操作取消 | 移动布局、其他危险操作确认后的真实远端执行 |
| 0.1.30 大纲导图 | 视图实机覆盖 Markdown 往返、CM6 输入与 Enter 保存、渲染器图片粘贴、首次加载及切换文件时的 SVG 导出保护，以及快速切换/关闭后的迟到读取隔离。源码覆盖见 `outline-mindmap-parser.test.ts`、`outline-load-guard.test.ts` | 系统中文 IME 首键、系统剪贴板、其他快捷键 |
| 0.1.30 QQ 反馈、视图和设置优化 | Inbox 实机验证反馈分流、发送者标签和普通笔记 callout | 从真实 bot 到本地的链路；导图键盘、编辑时同步、共享插件弹窗、看板大字号、贡献图与设置页 |
| 0.1.31 Clipper 扩展与桥接 | 独立 Chromium profile、真实 MV3、选区/全文、私有/公共剪藏、图片去重、链接插入和断线恢复 | Chrome/Edge 工具栏手动交互、外部站点适配及真实防盗链 |
| 0.1.31 作者重命名、管理员远端操作、AI 私密草稿 | 真实 MCP 草稿编辑、私有附件去重、发布冲突与重试；Obsidian 重命名迁移作者登记和旧设置重载；Git 拒绝优先于 WebDAV 删除 | 实机历史归因、独立 Git/S3 清理顺序、WebDAV 本身拒绝删除后的恢复 |
| 0.1.32 发布、隐私、代码示例与作者故障 | 源码测试；移动实机断言保留代码示例、普通链接、反链及图片宽度 | 带私有笔记发布/撤回的完整本地同步事务、同步恢复、作者查询失败时的最终状态 |

Android 尚未接入实机，桌面测试结果不计入 Android 覆盖。WebDAV/S3 fixture 针对客户端请求及故障行为，不等同于对生产对象存储、同步服务或扩展的兼容性验证。
