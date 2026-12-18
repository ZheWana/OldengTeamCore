# 揣进手机通勤读：移动端上手指南

Oldeng Team Core 的同步和阅读模块采用 100% 纯 Web 实现，在 Android 和 iOS 上都能直接用。这篇聊聊手机端怎么配同步、以及单手看书最顺手的几个姿势。

---

## 1. 手机端配同步与后台执行

1. 在手机版 Obsidian 里安装并启用 **Oldeng Team Core**，按 [5 分钟快速上手](/guide/quick-start) 拉取团队配置并导入远端。
2. 如果电脑已配置私人 S3 / WebDAV，先在电脑点 **同步私人笔记**。再点 **复制私人配置**，通过私密渠道传给自己。手机上启用 **私人笔记多端同步**，粘贴后点 **导入私人配置 → 同步私人笔记**。这串配置含网盘凭据，也会带入「随公共知识库一并同步」的选择。公共库导入后，仍需单独导入或同步私人笔记。使用 0.3.1 时请先看[旧版注意事项](/guide/faq#reset)。

<div class="phone-grid">
  <figure>
    <img src="/images/mobile-sync-progress.png" alt="手机端统一同步进度弹窗与后台执行按钮" />
    <figcaption>统一 0%–100% 整体进度条，点「后台执行」切后台不打扰</figcaption>
  </figure>
  <figure>
    <img src="/images/mobile-bookshelf.png" alt="手机端双列书架封面墙" />
    <figcaption>手机端自动切 2 列封面墙，点封面直接开读</figcaption>
  </figure>
</div>

同步过程全程走一条 **0% → 100% 的整体进度条**（不会每切一个阶段就归零重跑），误触屏幕周围也不会意外把弹窗关掉；如果一次要同步的文件比较多、不想干等着，直接点紫色的 **「后台执行」** 按钮继续看书或写笔记就行，等后台同步完顶部会轻弹一条 `同步已完成` 提醒你。

> [!TIP]
> **为什么手机第一次同步（或者隔了一周没同步）感觉比电脑慢？**
> 电脑端能直接调原生文件系统，而 Android 版 Obsidian 每次读写文件都要穿过一层系统存储桥。如果隔了很久一次合并几百个文件，手机可能会跑两三分钟——直接点「后台执行」让它慢慢跑就行；平时日常改几篇笔记，几秒就同步完了。

---

## 2. 沉浸式看书与底部大拇指栏

<div class="phone-grid">
  <figure>
    <img src="/images/mobile-immersive-reader.png" alt="手机端全屏沉浸式正文" />
    <figcaption>默认全屏沉浸阅读，只留极淡的章节名和进度百分比</figcaption>
  </figure>
  <figure>
    <img src="/images/mobile-bottom-progress.png" alt="手机端底部大拇指栏与进度回跳面板" />
    <figcaption>轻点中央呼出底部 5 键栏，含阅读时长与「上次读到这里」回跳</figcaption>
  </figure>
  <figure>
    <img src="/images/mobile-theme-typography.png" alt="手机端护眼纸色与胶囊排版面板" />
    <figcaption>4 色护眼纸色与微信读书风胶囊排版，单手大拇指直达</figcaption>
  </figure>
</div>

- **全屏沉浸，轻点中央呼出菜单**：正常看书时顶栏和底栏全部隐藏，只在左上角淡显章节名、右下角淡显进度；轻点屏幕中央，**目录 / 笔记 / 进度 / 主题 / 排版** 5 个高频按钮全部落在屏幕最底端，单手大拇指就能直接够到。
- **「上次读到这里」一键回跳**：拖进度条或从目录/搜索跳去前面查概念后，进度面板下方会出现 **`上次读到这里`** 按钮，点一下立刻跳回原处。
- **翻页靠「左右滑」**：手机端特意**取消了「点屏幕左右边缘翻页」**（单手坐地铁拿手机太容易误触），翻页模式直接左右滑，单击正文只负责呼出/收起菜单。

---

## 3. 搜本书、全屏笔记与单手划线

<div class="phone-grid">
  <figure>
    <img src="/images/mobile-book-search.png" alt="手机端搜本书关键词高亮" />
    <figcaption>目录顶部一键切「搜本书」，EPUB/PDF 全书定位</figcaption>
  </figure>
  <figure>
    <img src="/images/mobile-shared-bubble.png" alt="手机端全队共读细虚线与句末想法气泡" />
    <figcaption>全队共读细虚线 + 句末想法气泡，点一下看大家聊什么</figcaption>
  </figure>
  <figure>
    <img src="/images/mobile-notes-tabs.png" alt="手机端全屏笔记抽屉双 Tab" />
    <figcaption>全屏笔记抽屉，单行操作条 + 彩色竖条引用卡片</figcaption>
  </figure>
</div>

<div class="phone-grid">
  <figure>
    <img src="/images/mobile-sentence-select.png" alt="手机端双击选整句与底部胶囊" />
    <figcaption>双击正文直接选中整句话，底部浮出 4 色高亮与写想法胶囊</figcaption>
  </figure>
  <figure>
    <img src="/images/mobile-ime-compose.png" alt="手机端写想法避让软键盘" />
    <figcaption>写想法抽屉自动抬升到软键盘正上方，保存按钮 100% 露出</figcaption>
  </figure>
</div>

- **双击正文直接选整句**：手机系统长按选词每次只给选俩字？直接**双击正文**就能精准选中一整句话（PDF 跨行也会帮你连起来选），首尾自带可拖动水滴手柄方便扩选，底部同步浮出 **4 色高亮 + 写想法 + 复制** 胶囊条，避开上方的系统菜单。
- **输入区自动避让软键盘**：在阅读器里写想法、新建书卡或往看板添卡片时，输入区和保存按钮会自动抬到软键盘上方。

---

## 4. 手机夜间看 PDF 的救星组合

<div class="phone-grid">
  <figure>
    <img src="/images/mobile-pdf-crop-dark.png" alt="手机端 PDF 自动切白边与纯黑护眼" />
    <figcaption>PDF 开启自动切白边 + 纯黑底白字，OLED 屏观感直逼 EPUB</figcaption>
  </figure>
  <figure>
    <img src="/images/mobile-pdf-seamless.png" alt="手机端 PDF 连续滚动无缝衔接" />
    <figcaption>连续滚动两页之间 0px 纯黑无缝衔接</figcaption>
  </figure>
</div>

在手机小屏上看大部头扫描版 PDF（尤其是技术教材），强烈建议同时点亮 **自动切白边** + **OLED 纯黑**（或暖黄/淡绿护眼纸）——白边一裁文字立刻大一圈，黑底白字配上连续滚动 0 像素无缝衔接，晚上关灯躺床上刷书眼睛舒服多了！

---

## 5. 手机端单列看板

为了适应手机竖屏单手操作，移动端自动隐藏了依赖键鼠和大画布的思维导图入口，并把看板改成了 **顶部列切换胶囊条 + 单列全宽卡片流**：

<div class="phone-grid">
  <figure>
    <img src="/images/mobile-kanban.png" alt="手机端单列聚焦看板与顶部列胶囊" />
    <figcaption>顶部带色点胶囊一键切列，卡片菜单支持一键「移动到列」</figcaption>
  </figure>
</div>

点一下顶部胶囊就能切列，点卡片右上角 `⋯` 选 **「移动到列」** 就能把任务或书籍顺手挪到别的列，底部点 `+ 新建卡片` 随时记一条，彻底告别小屏横向硬拽。
