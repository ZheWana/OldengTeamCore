# 管理员：从零搭建服务器并建库

第一位管理员要做三件事：给笔记找一个私有 Git 仓库，给附件找一块团队存储，再用插件把第一篇笔记同步上去。**有现成服务就不必租服务器。** 下面用 `atlas` 团队举例，域名和账号都要换成你自己的。

| 你的情况 | 从哪里开始 |
| --- | --- |
| 已经有代码托管平台和网盘 | [创建空仓库和附件目录](#hosted) |
| 只有一台 Linux 服务器 | [用 Apache 搭 Git 和 WebDAV](#self-host) |
| 已有可用的团队知识库，只想接入新成员 | [给成员发配置](#invite)，然后让成员按 [快速上手](./quick-start.md#connect) 操作 |

## 1. 准备 Git 和附件存储

### 有现成的 Git 平台和网盘 {#hosted}

1. 在支持 **Git Smart HTTP** 的平台（如 Gitea、GitLab）新建**私有**仓库 `atlas`。不要勾选 README、许可证或 `.gitignore`，这些都会产生首次提交。复制 **HTTPS 克隆地址**，例如 `https://git.example.org/team/atlas.git`。
2. 给每位成员开通自己的账号，允许读取仓库、向 `main` 正常推送。管理员还需要创建 `main` 的权限。平台要求令牌时，使用仅授权该仓库读写的 HTTPS 访问令牌。保留禁止强推和删除分支的保护。
3. 给团队准备以下一种附件存储。已有个人网盘的，另建团队专用目录和受限账号，别把自己的网盘主密码发给队友。

   - **WebDAV**：启用服务，创建可读写的 `team-files` 目录。从服务商后台复制该目录的 WebDAV 地址，准备用户名和应用密码。浏览器里打开的文件分享链接不能用。
   - **S3**：创建禁止公开访问的桶，记下桶名、区域和 S3 API 地址。为团队创建专用访问密钥，允许列出所需范围、读取对象（含 `HEAD`）和上传对象。建议每个团队独立用桶；若共用桶，按前缀限制权限。

接着去 [插件里填连接参数](#settings)。客户端不需要安装 Git，也不用手动克隆仓库。

### 从一台 Linux 服务器开始 {#self-host}

以下示例使用 Debian / Ubuntu 和 Apache。先把域名（示例为 `notes.example.org`）解析到服务器，确保成员设备能访问 443 端口。Git 和 WebDAV 可以共用一个域名，数据分别保存在站点根目录之外。

**① 安装服务，创建空仓库和附件目录。** 以下命令中的 `atlas.git` 是新仓库，不能指向已有团队数据。命令按 Apache 默认的 `www-data` 用户和 `mpm_event` 模块编写。

```bash
sudo apt update
sudo apt install git apache2 apache2-utils
sudo a2enmod cgid dav dav_fs alias auth_basic
sudo install -d -o www-data -g www-data -m 0750 /srv/team-core/git/atlas.git /srv/team-core/files
sudo -u www-data git init --bare --initial-branch=main /srv/team-core/git/atlas.git
git --exec-path
```

最后一行通常输出 `/usr/lib/git-core`。如果不同，把下面 `ScriptAlias` 中的目录换成实际输出。`--bare` 创建的是服务器仓库，此时还没有提交。

**② 创建账号。** `alice` 是首位管理员，`bob` 是第二位成员。`atlas-files` 只供插件访问这个团队的附件目录。每条命令会提示你输入密码。

```bash
sudo htpasswd -B -c /etc/apache2/atlas-git.users alice
sudo htpasswd -B /etc/apache2/atlas-git.users bob
sudo htpasswd -B -c /etc/apache2/atlas-files.users atlas-files
sudo chown root:www-data /etc/apache2/atlas-{git,files}.users
sudo chmod 0640 /etc/apache2/atlas-{git,files}.users
```

`-c` 只在**首次创建对应密码文件**时用。以后添加成员照 `bob` 那行写，重复加 `-c` 会覆盖已有账号。这个基础示例中，所有 Git 账号都能写仓库；若需要区分管理员和普通成员，请在 Git 服务端设置分支保护或接收钩子。

**③ 配置 HTTPS 站点。** 如果还没有证书，按 [Certbot 的 Apache 指南](https://certbot.eff.org/instructions) 为域名申请证书，确认在成员设备上通过 HTTPS 打开站点没有证书警告。

用 `sudo apache2ctl -S` 找到该域名对应的站点配置文件。在它的 `<VirtualHost *:443>` 内添加下列配置。`/git/` 交给 Git 的 HTTP 后端，`/files/` 交给 WebDAV。不要把这些认证入口同时开在明文 HTTP 站点上。

```apache
SetEnv GIT_PROJECT_ROOT /srv/team-core/git
SetEnv GIT_HTTP_EXPORT_ALL 1
ScriptAlias /git/ /usr/lib/git-core/git-http-backend/
<Location "/git/">
    AuthType Basic
    AuthName "Atlas Git"
    AuthUserFile /etc/apache2/atlas-git.users
    Require valid-user
</Location>

Alias /files/ /srv/team-core/files/
<Directory "/srv/team-core/files">
    Dav On
    Options None
    AllowOverride None
    AuthType Basic
    AuthName "Atlas files"
    AuthUserFile /etc/apache2/atlas-files.users
    Require valid-user
</Directory>
```

**④ 检查配置并验证地址。** `configtest` 提示 `Syntax OK` 后再重启。下面的 Git 和 curl 命令分别提示输入 `alice` 和 `atlas-files` 的密码，不需要把密码写进命令行。

```bash
sudo apache2ctl configtest
sudo systemctl restart apache2
git ls-remote https://alice@notes.example.org/git/atlas.git
curl -u atlas-files -X PROPFIND -H 'Depth: 0' -i https://notes.example.org/files/
```

空仓库的 `git ls-remote` 应成功退出且没有分支输出；WebDAV 应返回 `207 Multi-Status`。以后备份时，`/srv/team-core/git/atlas.git` 和 `/srv/team-core/files` 要一起备份。仅恢复 Git 历史无法找回附件原件。

## 2. 在插件里填连接参数 {#settings}

在电脑上新建一个空白 Obsidian 库，按 [安装插件](./quick-start.md#install) 启用 Team Core。进入 **设置 → Oldeng Team Core**，在「个人身份与快速配置」填账号，再到「高级设置 → 团队底层配置与维护」点 **展开高级设置**。

| 设置项 | 上面自建站点的示例 | 从哪儿拿 |
| --- | --- | --- |
| 个人 username | `alice` | 本人的 Git 登录名，也用于笔记署名 |
| 团队密码 | `alice` 的 Git 密码 | 也可以是平台签发的 HTTPS 访问令牌 |
| Git 连接配置 → Git 远端 URL | `https://notes.example.org/git/atlas.git` | HTTPS 克隆地址，别用 SSH 地址或仓库网页 |
| 公共附件存储 → 存储方式 | `WebDAV` | 选择团队共用的存储，别填到「私人笔记多端同步」 |
| WebDAV 地址 | `https://notes.example.org/files/` | 上一步验证过的目录地址 |
| WebDAV 用户名、密码 | `atlas-files` 和它的密码 | 附件目录账号，独立于 Git 账号 |

如果选的是 **S3 对象存储**，用下面六项替换 WebDAV 配置。示例使用 AWS 的新加坡区域，其他服务商按实际值填写。

| 设置项 | 示例或来源 |
| --- | --- |
| Endpoint | `https://s3.ap-southeast-1.amazonaws.com`，不要把桶名再拼到路径末尾 |
| Region | `ap-southeast-1`，按桶所在区域填写 |
| Bucket / Space | `atlas-team-files`，换成实际桶名 |
| Prefix | `atlas`，插件会把对象放在 `atlas/sha256/` 下；独立桶也可留空 |
| Access Key / Secret Key | 团队专用密钥对，不能用云平台管理员主密钥 |

如果你是加入已有团队的成员，填完直接去 [导入远端](./quick-start.md#import)。

## 3. 管理员首次建库 {#initialize}

1. 在库根目录新建 `同步测试.md`，写一句话，用 Obsidian 粘贴一张小图。这样一次就能验证笔记和附件两条链路。
2. 确认目标仓库是空的、当前库里的公共内容都可以共享。打开 **高级设置 → 危险操作与仓库重置 → 初始化并同步当前知识库**，点 **初始化远端**，确认「初始化并同步」。只由一人执行一次。
3. 同步完成后，检查远端 `main` 分支是否有 `同步测试.md` 和 `.team/assets-manifest.json`。图片原件在 WebDAV 目录或 S3 桶中，Git 仓库里只保存附件清单。自建站点可再运行一次 `git ls-remote`，现在应该能看到 `refs/heads/main`。

> [!WARNING]
> 提示「远端仓库已有提交」时先停下来。已有团队库用「导入远端」；若平台自动创建了 README，请另建一个真正的空仓库。不要用「清空远端测试数据」解决初始化问题。

## 4. 给成员发配置 {#invite}

**每人使用独立 Git 密码或令牌时，推荐手动配置。** 把上面的连接参数表发给成员，分别开通账号，附件凭据用团队密码管理器共享。成员填自己的 Git 账号和密码，直接点「导入远端」。

**需要离线导入时**，在「个人身份与快速配置 → 配置字符串」点 **复制导出字符串**。`tc1.` 只是压缩编码，包含当前 Git 密码和附件存储凭据。只有确认其中的凭据允许全员持有时才能私下分发。不要从带有管理员个人令牌的配置直接导出给成员。

### 可选：在线分发加密配置 {#config-service}

如果希望成员点「从服务器拉取」就能获得参数，再部署支持团队配置接口的伴生服务。上面的 Apache 示例只提供 Git 和 WebDAV。没有伴生服务时，把「服务器加密配置」留空即可。

1. 在带有 `/api/team-config` 接口的 OldengTeamCompanion 源码目录中，使用 Node.js 启动 `src/server.mjs`。服务只监听本机 `127.0.0.1:8787`，用 `COMPANION_DATA_DIR` 指定服务账号可写的持久化目录，并把 `ADMIN_USERS` 显式设为管理员账号，如 `alice`。
2. 在 Git 站点的 HTTPS 反向代理上，将 `/team-core-inbox/api/team-config` 转发到 `http://127.0.0.1:8787/api/team-config`。用与 Git 相同的账号校验身份，允许成员 `GET`、仅管理员 `PUT`。如启用代理身份认证，代理必须覆盖客户端传入的身份头，只转发已验证的用户。不要将服务端口直接暴露到公网。
3. 管理员在插件顶部「服务器加密配置」填 `https://notes.example.org/team-core-inbox/api/team-config`，在「团队公共管理」的「推送团队加密配置到服务器」中设置独立的长口令，点 **加密推送到服务器**。首次使用先推送，成员才能拉取。
4. 把地址、账号信息和解密口令通过可信渠道交给成员。**团队密码**用于服务器登录，**团队口令**用于在本机加解密配置。加密只保护配置的传输与存储，成员解密后仍能获得其中的共享凭据；与离线导出一样，先确认凭据可共享。

### 可选：为团队提供听书语音服务 {#tts-service}

阅读器内置的听书功能采用三层接入策略，不部署额外服务端也能使用：

1. **自定义语音接口（最高优先）**：任何个人或外部团队成员都可以在 **设置 → Oldeng Team Core → 阅读听书** 中填入任意 OpenAI 兼容语音合成接口（例如自建的本地语音服务或第三方语音 API，路径形如 `POST /v1/audio/speech`，返回 `audio/mpeg` 或 `audio/wav`）。
2. **团队伴生 Edge 语音中转（团队零配置）**：若团队已部署伴生服务，只需在同机运行一个仅监听 `127.0.0.1:8788` 的 `edge-tts` 常驻服务，并让伴生服务在 `/api/tts/edge` 接收经团队账号认证后的 `POST { text, voice, rate }` 请求并转发返回 `audio/mpeg`。反向代理沿用 `/team-core-inbox/api/` 的团队 Basic Auth 即可，成员无需额外填写任何语音配置。
3. **系统语音自动回退（免部署）**：如果既未配置自定义语音接口，服务器也未开启伴生语音服务，插件会自动回退使用设备内置的系统语音进行朗读。

## 5. 用第二个账号验收 {#verify}

让 `bob` 在另一台设备或另一个空白库里按 [加入团队](./quick-start.md#connect) 操作，点「导入远端」。打开 `同步测试.md`，确认文字和图片都能显示。再让 `bob` 加一句话并点「立即同步」，`alice` 也点一次同步，应能看到这句话。这样才能确认双方都能读写，且图片并非来自第一台设备的缓存。

| 卡在哪里 | 先查什么 |
| --- | --- |
| Git 返回 401 / 403 | 检查个人账号、团队密码或令牌、`main` 推送权限。若站点启用了 `/team-core-inbox/api/whoami`，初始化还需管理员身份。 |
| 提示远端为空或找不到 `main` | 确认管理员已初始化，成员填的是同一仓库的 HTTPS 克隆地址。 |
| 能看文字，打开图片失败 | 核对双方的桶、区域、前缀或 WebDAV 目录是否相同。WebDAV 需支持 `MKCOL`、`HEAD`、`PUT`、`GET`。 |
| 小图正常，但大文件失败 | 用超过 8 MiB 的附件测试。检查代理上传上限、`HEAD` 返回的文件大小，以及分片下载是否返回 `206` 和正确的 `Content-Range`。WebDAV 请填写最终地址，避免大文件上传时重定向。 |
| 配置拉取报 404 / 解密失败 | 404 先查接口路径和管理员是否已推送；解密失败核对团队口令。若只搭了 Git 和附件存储，改用手填。 |
## 公共插件迁移

自建 Git 站点需在同一域名提供 `/team-core-inbox/api/whoami`，经账号验证后返回当前用户名和 `isAdmin: true` 才能发布或迁移公共插件。接口缺失、断网或身份无法确认时，管理功能暂停。插件包和配置先上传到对象存储，Git 推送钩子无法保护这一步。普通成员仍可同步已发布的版本。

先让成员完成同步并升级客户端，再启用服务端 0.4.0 门禁。管理员在「公共插件管理」选择「迁移至对象存储分发」，上传成功后检查清单并同步。Git 只跟踪 `.team/shared-plugins.json` 清单，已安装的本地插件仍保留。

插件升级时，管理员在同一页面发布快照并同步。成员同步后按哈希拉取，遇到本地文件损坏时可重装。`data.json` 默认只在本地缺失时写入；勾选「强制覆盖」会提高配置修订号，成员收到该修订时覆盖一次。安装后按提示重启 Obsidian。
