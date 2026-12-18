# 浏览器剪藏（OldengClipper）

刷知乎、逛 B 站、看公众号遇到干货，顺手塞进浏览器收藏夹的下场大家都懂——**进书签等于进赛博骨灰盒，这辈子大概率再也没点开过**（至少笔者的收藏夹已经积灰三年了。

**OldengClipper** 是专门搭配 Oldeng Team Core 用的 Chrome / Edge 扩展，刷网页时点一下就能把干净正文、公式、图片甚至豆瓣书卡直接「空投」进你的 Obsidian 知识库。

---

## 1. 安装与零配置直连

直接从官方扩展商店一键安装 **OldengClipper**：

- **Chrome 用户**：前往 [Chrome Web Store 安装 OldengClipper](https://chromewebstore.google.com/detail/oldengclipper/hdpfhfpeneaefdeidilefmhcmpmgflcm?hl=zh-CN)
- **Edge 用户**：前往 [Microsoft Edge 加载项商店安装 OldengClipper](https://microsoftedge.microsoft.com/addons/detail/oldengclipper/apendbfmgilboipamdkpikldclilikjg?hl=zh-cn)

<details>
<summary>打不开浏览器商店？点这里看 30 秒离线安装法</summary>

1. 去 [GitHub Releases](https://github.com/ZheWana/OldengTeamCore/releases/latest) 下载 `OldengClipper-*.zip` 并解压成一个文件夹。
2. 在浏览器地址栏打开 `chrome://extensions/`（Edge 打开 `edge://extensions/`），打开右上角的 **开发者模式**。
3. 点左上角 **加载已解压的扩展程序**，选中刚才解压出来的文件夹即可。

</details>

装好后把蓝色黑曜石图标固定在浏览器工具栏上。只要你电脑上的 Obsidian 开着，点一下图标它就会通过本机 `127.0.0.1` 自动连上当前知识库——**不用抄端口、不用配 Token，打开即用**。

> [!TIP]
> 连不上时，确认桌面端 Obsidian 正在运行，且 **设置 → Oldeng Team Core → AI 协作与本地接口 → 启用本地 AI 桥接服务** 已开启，再点扩展里的 **重新连接**。

---

## 2. 两种剪藏姿势

### 方式 A：点图标精细剪藏（推荐初次使用）

在任意文章页面点一下扩展图标，可以顺手选好：
- **保存区域**：默认落进 `私人笔记/剪藏`（先收进自己手里慢慢消化），也可以一键切到公共专题目录；
- **目标目录**：实时同步你知识库当前的完整文件夹树；
- **范围与标签**：支持收「整篇正文」或「当前选中内容」，自定义标题与标签。

内置 **22 套主流站点适配器**（微信公众号、知乎回答与专栏、B 站视频与专栏、CSDN、掘金、少数派、GitHub、YouTube 等），会自动把满屏广告和侧边栏扒干净，数学公式也能无损还原成 LaTeX。

> **图片存在哪里？** 默认勾选「图片转存为内容寻址附件」。转存成功的图片跟着文章走：私人剪藏存到 `私人笔记/assets/`，公共剪藏存到 `assets/`，团队同步后队友也能下载。右键剪藏会沿用上次选的区域，拿不准时先打开扩展确认。

### 方式 B：右键静默剪藏（懒人高频必备）

连弹窗都懒得点？在网页空白正文处右键选 **「剪藏当前页面到 Oldeng Team Core」**，或者划选一段话右键选 **「剪藏选中内容到 Oldeng Team Core」**，扩展会按你上次选好的目录默默存好：

- 图标闪一下绿色 **`✓`** → 剪藏成功；
- 图标闪一下红色 **`!`** → 出现异常（点开图标能看到具体原因）。

---

## 3. 逛豆瓣读书，顺手建书卡

![OldengClipper 豆瓣读书一键建卡](/images/clipper-douban.png)

打开任意豆瓣图书详情页再点扩展，界面会自动变成 **创建书籍卡** 模式：

- 下方选「私人（推荐）」目录自动切到 `私人笔记/书库`，选「公共」自动切到 `书库`；
- 豆瓣评分、ISBN、作者、出版社、简介和封面一并打包建好书卡；
- 如果偶尔遇到豆瓣图床拉取超时，扩展会先跳过封面照常把书卡建好，并在弹窗里提示你一声，日后随时可以补换封面。

等以后下好了这本电子书，直接把 `.epub` 或 `.pdf` 拖到书架上对应的书卡上就能绑定开读（见 [拖书进架与共读长文](/guide/reading-flow)）。

---

## 4. 顺手投递进看板或指定笔记

剪藏弹窗底部勾一下 **「顺手将链接插入指定笔记 / 看板」**，就能把刚收进来的文章或书卡直接塞进你看板的 `灵感` 或 `待读` 列里（或者追加到某篇汇总笔记末尾），彻底告别“收藏完就忘”的命运。
