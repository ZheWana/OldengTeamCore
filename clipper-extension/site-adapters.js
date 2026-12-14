/**
 * Site-specific adapters + universal DOM-to-Markdown engine for OldengClipper.
 * Runs in both Chrome/Edge content scripts (window.TeamCoreClipperEngine) and Node/Vitest tests.
 */
(function initTeamCoreClipperEngine(globalScope) {
  const COMMON_NOISE_SELECTORS = [
    "style", "noscript", "iframe", "video", "audio", "button", "form", "input", "select", "textarea",
    "nav", "footer", "aside", ".advertisement", ".ads", ".reward", ".like-btn",
    ".qr_code_pc", "#js_pc_qr_code", ".rich_media_tool", ".recommend-box",
    ".comment-box", ".Post-SideActions", ".ContentItem-actions", ".article-bar-bottom",
    ".hljs-ln-numbers", ".line-numbers-rows", ".line-numbers-wrapper", ".gutter",
    ".enlighter-toolbar", ".copy-code-btn", ".code-copy", "[data-copy-code]",
    ".hljs-button", ".pre-numbering", ".cnblogs_code_toolbar", ".cnblogs_code_copy",
    ".code-snippet__line-index", ".zeroclipboard-container", "clipboard-copy",
    ".code-block-extension-header", ".highlight__panel", ".entry-meta", ".post-meta",
    ".subscription-widget-wrap", ".captioned-button-wrap",
    ".MathJax", ".MathJax_Preview", ".MathJax_Display", ".MJX_Assistive_MathML", "span.mjx-chtml"
  ];

  const KNOWN_LANG_LABELS = new Set([
    "markdown", "md", "json", "yaml", "yml", "bash", "sh", "shell", "zsh", "powershell", "ps1",
    "python", "py", "javascript", "js", "typescript", "ts", "tsx", "jsx", "c", "cpp", "c++",
    "csharp", "cs", "java", "go", "rust", "sql", "html", "css", "scss", "xml", "toml", "ini",
    "dockerfile", "makefile", "verilog", "systemverilog", "vhdl", "matlab", "text", "plaintext",
    "diff", "lua", "php", "ruby", "swift", "kotlin", "cmake"
  ]);

  const SITE_ADAPTERS = [
    {
      id: "wechat",
      name: "微信公众号",
      match: (host) => host.includes("mp.weixin.qq.com"),
      titleSelectors: ["#activity-name", "h1.rich_media_title"],
      authorSelectors: ["#js_name", ".profile_nickname"],
      dateSelectors: ["#publish_time"],
      contentSelectors: ["#js_content"],
      noiseSelectors: ["#js_pc_qr_code", ".qr_code_pc", ".reward_area", "mp-miniprogram", "mp-common-profile", ".wx_profile_card_inner"]
    },
    {
      id: "zhihu-zhuanlan",
      name: "知乎专栏",
      match: (host) => host.includes("zhuanlan.zhihu.com"),
      titleSelectors: [".Post-Title", "h1"],
      authorSelectors: [".AuthorInfo-name", 'meta[name="author"]'],
      dateSelectors: [".ContentItem-time", 'meta[itemprop="datePublished"]'],
      contentSelectors: [".Post-RichTextContainer", "article"],
      noiseSelectors: [".Post-SideActions", ".ContentItem-actions", ".Catalog", ".LinkCard-backdrop", ".Reward"]
    },
    {
      id: "zhihu-answer",
      name: "知乎回答",
      match: (host) => host.includes("zhihu.com"),
      titleSelectors: [".QuestionHeader-title", "h1"],
      authorSelectors: [".QuestionAnswer-content .AuthorInfo-name", ".AnswerCard .AuthorInfo-name", ".AuthorInfo-name"],
      dateSelectors: [".QuestionAnswer-content .ContentItem-time", ".AnswerCard .ContentItem-time", ".ContentItem-time"],
      contentSelectors: [".QuestionAnswer-content .RichContent-inner", ".AnswerCard .RichContent-inner", ".List-item .RichContent-inner", ".RichContent-inner"],
      noiseSelectors: [".ContentItem-actions", ".Reward", ".LinkCard-backdrop", ".QuestionHeader-detail"]
    },
    {
      id: "csdn",
      name: "CSDN",
      match: (host) => host.includes("csdn.net"),
      titleSelectors: [".title-article", "#articleContentId", "h1"],
      authorSelectors: [".follow-nickName", ".username"],
      dateSelectors: [".bar-content .time", ".up-time"],
      contentSelectors: ["#content_views", "#article_content"],
      noiseSelectors: [".hljs-button", ".pre-numbering", ".recommend-box", ".blog-tags-box", "#blogExtensionBox", ".hide-article-box"],
      unwrapSelectors: ["a.words-blog", "a.hl-git-1", "a.hl-1"]
    },
    {
      id: "cnblogs",
      name: "博客园",
      match: (host) => host.includes("cnblogs.com"),
      titleSelectors: ["#cb_post_title_url", ".postTitle2", "h1.postTitle", "h1"],
      authorSelectors: ["#Header1_HeaderTitle", ".postDesc a"],
      dateSelectors: ["#post-date"],
      contentSelectors: ["#cnblogs_post_body"],
      noiseSelectors: [".cnblogs_code_toolbar", ".cnblogs_code_copy", "#blog_post_info_block", "#MySignature"]
    },
    {
      id: "juejin",
      name: "掘金",
      match: (host) => host.includes("juejin.cn"),
      titleSelectors: [".article-title", "h1"],
      authorSelectors: [".author-name .name", ".username"],
      dateSelectors: ["time.time", "time[datetime]"],
      contentSelectors: [".article-viewer .markdown-body", ".markdown-body"],
      noiseSelectors: [".code-block-extension-header", ".copy-code-btn"]
    },
    {
      id: "segmentfault",
      name: "思否",
      match: (host) => host.includes("segmentfault.com"),
      titleSelectors: ["h1.h2", "h1"],
      authorSelectors: [".article-author strong", ".author-name"],
      contentSelectors: ["article.article", ".article-fmt"],
      noiseSelectors: [".widget-codetool"]
    },
    {
      id: "oschina",
      name: "开源中国",
      match: (host) => host.includes("oschina.net"),
      titleSelectors: ["h1.article-box__title", "h1"],
      authorSelectors: [".article-box__meta a", ".author-name"],
      contentSelectors: [".article-detail", ".content"],
      noiseSelectors: [".ad-wrap", ".code-copy"]
    },
    {
      id: "geekbang",
      name: "极客时间",
      match: (host) => host.includes("geekbang.org") || host.includes("infoq.cn"),
      titleSelectors: ["h1", ".article-title"],
      authorSelectors: [".author-name", ".article-author"],
      contentSelectors: [".article-content", ".slate-editor", ".markdown-body", "article"],
      noiseSelectors: [".comment-container", ".audio-player"]
    },
    {
      id: "cloud-dev",
      name: "云开发者社区",
      match: (host) => host.includes("developer.aliyun.com") || host.includes("cloud.tencent.com"),
      titleSelectors: ["h1.article-title", ".J-articleTitle", "h1"],
      authorSelectors: [".author-name", ".J-authorName"],
      contentSelectors: [".article-inner", ".J-articlePanel", ".com-markdown-collpase-hide", ".markdown-body"],
      noiseSelectors: [".article-hide-box", ".copy-btn"]
    },
    {
      id: "bilibili-video",
      name: "B站视频",
      match: (host, pathname) => host.includes("bilibili.com") && /^\/video\//i.test(pathname),
      titleSelectors: ["h1.video-title", "h1"],
      authorSelectors: [".up-name"],
      dateSelectors: [".pubdate-ip-text", ".pubdate-text"],
      contentSelectors: [],
      isBilibiliVideo: true
    },
    {
      id: "bilibili-read",
      name: "B站专栏",
      match: (host) => host.includes("bilibili.com"),
      titleSelectors: [".opus-module-title__text", "h1.title", "h1"],
      authorSelectors: [".opus-module-author__name", ".up-name"],
      dateSelectors: [".opus-module-author__pub__text", ".publish-text", ".create-time"],
      contentSelectors: [".opus-module-content", "#read-article-holder", ".article-holder"],
      noiseSelectors: [".article-action-bar", ".opus-module-bottom", ".opus-module-comment"]
    },
    {
      id: "xiaoheihe",
      name: "小黑盒",
      match: (host) => host.includes("xiaoheihe.cn"),
      titleSelectors: [".post-title", ".link-title", "h1"],
      authorSelectors: [".user-name", ".author-name", ".nickname"],
      contentSelectors: [".post-content", ".link-content", ".hb-cpt__post-content", ".article-content", "article"],
      noiseSelectors: [".comment-list", ".comments", ".post-comment", ".comment-wrapper", ".hb-cpt__comment", ".link-reply", ".reply-list", ".user-info", ".post-author"]
    },
    {
      id: "xiaohongshu",
      name: "小红书",
      match: (host) => host.includes("xiaohongshu.com") || host.includes("xhslink.com"),
      titleSelectors: ["#detail-title", ".note-content .title", 'meta[property="og:title"]', "h1"],
      authorSelectors: [".author-wrapper .username", ".author-container .username", ".username"],
      dateSelectors: [".bottom-container .date", ".note-content .date"],
      contentSelectors: [],
      isXiaohongshu: true
    },
    {
      id: "sspai",
      name: "少数派",
      match: (host) => host.includes("sspai.com"),
      titleSelectors: ["#article-title", ".article-title", "h1"],
      authorSelectors: [".article-author .nickname", ".nickname", ".author-name"],
      dateSelectors: [".timer", ".article-meta time"],
      contentSelectors: [".article-body .content", ".wangEditor-txt", ".article-body"],
      noiseSelectors: [".article-action", ".comment-wrapper", ".recommend-wrapper", ".share-box", ".reward-box"]
    },
    {
      id: "douban",
      name: "豆瓣",
      match: (host) => host.includes("douban.com"),
      titleSelectors: ['h1 span[property="v:summary"]', ".note-header h1", ".topic-content h1", "h1"],
      authorSelectors: ['span[property="v:reviewer"]', ".note-author", ".from a"],
      dateSelectors: [".main-meta", ".pub-date", ".create-time"],
      contentSelectors: [".review-content", "#link-report .note", "#link-report .topic-richtext", "#link-report"],
      noiseSelectors: [".main-panel-useful", ".review-panel", ".sns-bar", "#comments", ".topic-reply", ".copyright"]
    },
    {
      id: "youtube",
      name: "YouTube",
      match: (host) => host.includes("youtube.com") || host === "youtu.be",
      titleSelectors: [
        "h1.ytd-watch-metadata yt-formatted-string",
        "h1.ytd-watch-metadata",
        'meta[name="title"]',
        'meta[property="og:title"]',
        "h1"
      ],
      authorSelectors: [
        "ytd-watch-metadata ytd-channel-name a",
        'link[itemprop="name"]',
        'meta[name="author"]'
      ],
      dateSelectors: [
        'meta[itemprop="datePublished"]',
        'meta[itemprop="uploadDate"]',
        "#info-strings yt-formatted-string"
      ],
      contentSelectors: [],
      isYouTubeVideo: true
    },
    {
      id: "github",
      name: "GitHub",
      match: (host) => host.includes("github.com"),
      titleSelectors: [".gh-header-title .js-issue-title", "#readme h1", "article.markdown-body h1", "h1"],
      authorSelectors: [".author", 'meta[name="author"]'],
      contentSelectors: ["article.markdown-body", ".comment-body", ".markdown-body"],
      noiseSelectors: [".zeroclipboard-container", "clipboard-copy", "a.anchor"]
    },
    {
      id: "stackoverflow",
      name: "Stack Overflow",
      match: (host) => host.includes("stackoverflow.com") || host.includes("stackexchange.com"),
      titleSelectors: ["#question-header h1", "h1"],
      authorSelectors: [".user-details a"],
      contentSelectors: [],
      isStackOverflow: true
    },
    {
      id: "medium-substack",
      name: "Medium / Substack",
      match: (host) => host.includes("medium.com") || host.includes("substack.com"),
      titleSelectors: ["h1.post-title", "h1"],
      authorSelectors: ['meta[name="author"]', 'a[rel="author"]'],
      contentSelectors: [".available-content .body.markup", "article"],
      noiseSelectors: [".subscription-widget-wrap", ".captioned-button-wrap", ".speechify-ignore"]
    },
    {
      id: "devto-hashnode",
      name: "Dev.to / Hashnode",
      match: (host) => host.includes("dev.to") || host.includes("hashnode.dev"),
      titleSelectors: ["h1"],
      authorSelectors: ['meta[name="author"]', ".crayons-link"],
      contentSelectors: ["#article-body", ".prose", "article"],
      noiseSelectors: [".highlight__panel"]
    },
    {
      id: "generic",
      name: "",
      match: () => true,
      titleSelectors: [".entry-title", ".post-title", "article h1", 'meta[property="og:title"]', "main h1", "h1"],
      authorSelectors: ['meta[name="author"]', 'a[rel="author"]', ".author-name"],
      contentSelectors: [
        ".vp-doc",
        ".theme-doc-markdown",
        ".entry-content",
        ".post-content",
        ".article-content",
        ".post-body",
        ".markdown-body",
        ".prose",
        "article",
        "main",
        "[role='main']"
      ],
      noiseSelectors: []
    }
  ];

  function cleanUrl(rawUrl) {
    try {
      const u = new URL(rawUrl);
      const dropKeys = [];
      for (const key of u.searchParams.keys()) {
        if (/^(utm_|spm|depth_1-utm_|vd_source|from_spmid|share_|fbclid|gclid|h_camp|h_session_id|h_src|new_post_share)/i.test(key)) {
          dropKeys.push(key);
        }
      }
      for (const k of dropKeys) u.searchParams.delete(k);
      return u.toString();
    } catch {
      return rawUrl;
    }
  }

  function pickAdapter(urlStr) {
    let host = "";
    let pathname = "/";
    try {
      const u = new URL(urlStr);
      host = u.hostname.toLowerCase();
      pathname = u.pathname;
    } catch {
      // Fallback to generic.
    }
    for (const adapter of SITE_ADAPTERS) {
      if (adapter.match(host, pathname)) return adapter;
    }
    return SITE_ADAPTERS[SITE_ADAPTERS.length - 1];
  }

  function queryFirstText(doc, selectors) {
    for (const sel of selectors || []) {
      const el = doc.querySelector(sel);
      if (!el) continue;
      const tag = el.tagName?.toLowerCase();
      const val = tag === "meta" || tag === "link"
        ? el.getAttribute("content")
        : el.textContent;
      if (val && val.trim()) return val.replace(/\s+/g, " ").trim();
    }
    return "";
  }

  function normalizePublishedDate(raw) {
    const text = String(raw || "").trim();
    if (!text) return "";
    // 1. Direct YYYY-MM-DD [HH:mm] pattern (handles Chinese prefixes like "发布于 2024-05-12 10:30")
    const ymdMatch = /(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:[T\s]+(\d{1,2}):(\d{2}))?/.exec(text);
    if (ymdMatch) {
      const pad = (n) => String(n).padStart(2, "0");
      const datePart = `${ymdMatch[1]}-${pad(ymdMatch[2])}-${pad(ymdMatch[3])}`;
      if (ymdMatch[4] !== undefined && ymdMatch[5] !== undefined) {
        const hhmm = `${pad(ymdMatch[4])}:${pad(ymdMatch[5])}`;
        return hhmm === "00:00" ? datePart : `${datePart} ${hhmm}`;
      }
      return datePart;
    }
    // 2. Fallback to JS Date.parse (handles "November 25, 2026" or ISO strings)
    const parsed = new Date(text);
    if (!Number.isNaN(parsed.getTime()) && parsed.getFullYear() >= 1995 && parsed.getFullYear() <= 2100) {
      const pad = (n) => String(n).padStart(2, "0");
      return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}`;
    }
    return "";
  }

  function extractJsonLdDate(doc) {
    const scripts = doc.querySelectorAll('script[type="application/ld+json"]');
    for (const s of scripts) {
      try {
        const data = JSON.parse(s.textContent || "");
        const list = Array.isArray(data) ? data : (Array.isArray(data?.["@graph"]) ? data["@graph"] : [data]);
        for (const item of list) {
          const candidate = item?.datePublished || item?.dateCreated || item?.uploadDate;
          if (typeof candidate === "string") {
            const norm = normalizePublishedDate(candidate);
            if (norm) return norm;
          }
        }
      } catch {
        // Ignore malformed JSON-LD blocks.
      }
    }
    return "";
  }

  function extractPublishedAt(doc, adapter) {
    const selectors = [
      ...(adapter.dateSelectors || []),
      'meta[property="article:published_time"]',
      'meta[name="article:published_time"]',
      'meta[name="publishdate"]',
      'meta[name="pubdate"]',
      'meta[itemprop="datePublished"]',
      "time[datetime]",
      ".entry-date",
      ".post-date",
      ".published"
    ];
    for (const sel of selectors) {
      const el = doc.querySelector(sel);
      if (!el) continue;
      const raw =
        el.getAttribute?.("datetime") ||
        (el.tagName?.toLowerCase() === "meta" ? el.getAttribute("content") : el.textContent) ||
        "";
      const norm = normalizePublishedDate(raw);
      if (norm) return norm;
    }
    return extractJsonLdDate(doc);
  }

  function doubanBook(doc, urlStr) {
    const url = new URL(urlStr);
    if (url.hostname !== "book.douban.com" || !/^\/subject\/\d+\/?$/.test(url.pathname)) return;
    const meta = key => doc.querySelector(`meta[property="${key}"]`)?.getAttribute("content")?.trim() || "";
    const title = (queryFirstText(doc, ['h1 [property="v:itemreviewed"]', 'h1 [property="v:summary"]']) ||
      meta("og:title") || doc.querySelector("h1")?.textContent || "").replace(/\s*\(豆瓣\)\s*$/, "").trim();
    const info = doc.querySelector("#info");
    if (!title || (!info && meta("og:type") !== "book" && !meta("book:isbn"))) return;
    // Douban uses both wrapped label rows and bare text separated by <br>.
    const rows = new Map();
    if (info) {
      const copy = info.cloneNode(true);
      for (const br of copy.querySelectorAll("br")) br.replaceWith("\u001e");
      for (const row of copy.textContent.split("\u001e")) {
        const match = /^\s*(作者|出版社|ISBN|分类)\s*[:：](.+)/i.exec(row.replace(/\s+/g, " "));
        if (match) rows.set(match[1].toUpperCase(), match[2].trim());
      }
    }
    const unique = values => [...new Set(values.map(s => s.trim()).filter(Boolean))];
    let authors = unique((rows.get("作者") || "").split(/\s*\/\s*|、/));
    if (!authors.length) authors = unique(Array.from(doc.querySelectorAll('meta[property="book:author"]'), el => el.content || ""));
    if (!authors.length) authors = unique(Array.from(doc.querySelectorAll('#info a[href*="/author/"], #info a[href*="/person/"]'), el => el.textContent));
    const categories = unique([...Array.from(doc.querySelectorAll('#db-tags-section a.tag, #db-tags-section a[href*="/tag/"], .subject-tags a.tag'), el => el.textContent),
      ...(rows.get("分类") || meta("book:tag")).split(/[,，、/]/)]);
    const image = doc.querySelector("#mainpic img");
    const raw = meta("og:image") || image?.getAttribute("data-src") || image?.getAttribute("src");
    let coverUrl = "";
    if (raw) {
      try {
        const cover = new URL(raw, url);
        if (/^https?:$/.test(cover.protocol)) coverUrl = cover.href;
      } catch { /* Cover is optional. */ }
    }
    const rating = Number(queryFirstText(doc, ['#interest_sectl .rating_num', '[property="v:average"]', '.rating_num']) || meta("v:average"));
    return { title, authors, coverUrl, categories, isbn: rows.get("ISBN") || meta("book:isbn"),
      ...(rating > 0 && rating <= 10 ? { rating } : {}),
      publisher: rows.get("出版社") || meta("book:publisher"), sourceUrl: url.origin + url.pathname };
  }

  function pickSiteMeta(doc, urlStr, win) {
    const adapter = pickAdapter(urlStr);
    let host = "";
    try { host = new URL(urlStr).hostname.toLowerCase(); } catch {}
    const ogSite = doc.querySelector('meta[property="og:site_name"]')?.getAttribute("content")?.trim();
    const rawTitle =
      queryFirstText(doc, adapter.titleSelectors) ||
      doc.querySelector('meta[property="og:title"]')?.getAttribute("content")?.trim() ||
      (doc.title || "").trim();
    const cleanedTitle = rawTitle
      .replace(/\s+/g, " ")
      .replace(/\s*-\s*YouTube$/i, "")
      .replace(/(?:_哔哩哔哩_bilibili|\s*-\s*哔哩哔哩)$/i, "")
      .replace(/\s*[¶#]+$/, "")
      .trim();
    const author =
      queryFirstText(doc, adapter.authorSelectors) ||
      doc.querySelector('meta[name="author"]')?.getAttribute("content")?.trim() ||
      "";
    const publishedAt = extractPublishedAt(doc, adapter);
    const bookMeta = host === "book.douban.com" && doubanBook(doc, urlStr);
    const selection = win?.getSelection?.();
    const hasSelection = Boolean(selection && !selection.isCollapsed && selection.toString().trim().length > 0);
    return {
      adapterId: adapter.id,
      ...(bookMeta ? { bookMeta } : {}),
      title: cleanedTitle,
      url: cleanUrl(urlStr),
      siteName: adapter.name || ogSite || host,
      author: author.replace(/\s+/g, " ").trim(),
      publishedAt,
      hasSelection
    };
  }

  function resolveImageSrc(img, baseUrl) {
    const raw =
      img.getAttribute("data-actualsrc") ||
      img.getAttribute("data-original") ||
      img.getAttribute("data-src") ||
      img.currentSrc ||
      img.getAttribute("src") ||
      "";
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("data:image/svg+xml")) return "";
    try {
      return new URL(trimmed, baseUrl).href;
    } catch {
      return trimmed;
    }
  }

  function detectCodeLang(codeEl, preEl) {
    const langBadge = preEl?.parentElement?.querySelector?.(".code-block-extension-lang, span.lang");
    if (langBadge?.textContent?.trim()) {
      const candidate = langBadge.textContent.trim().toLowerCase();
      if (KNOWN_LANG_LABELS.has(candidate)) return candidate;
    }
    const attrs = [
      codeEl?.getAttribute?.("data-language"),
      preEl?.getAttribute?.("data-language"),
      preEl?.querySelector?.("[data-language]")?.getAttribute?.("data-language"),
      preEl?.parentElement?.getAttribute?.("data-language"),
      codeEl?.className,
      preEl?.className,
      preEl?.parentElement?.className
    ].filter(Boolean).join(" ");
    const directLang = [
      codeEl?.getAttribute?.("data-language"),
      preEl?.getAttribute?.("data-language"),
      preEl?.querySelector?.("[data-language]")?.getAttribute?.("data-language"),
      preEl?.parentElement?.getAttribute?.("data-language")
    ].find((v) => v && KNOWN_LANG_LABELS.has(v.trim().toLowerCase()));
    if (directLang) return directLang.trim().toLowerCase();
    const match = /(?:language-|lang-|enlighter-l-|brush:\s*)([a-z0-9_+#-]+)/i.exec(attrs);
    if (match) return match[1].toLowerCase();
    // Match standalone Highlight.js / Hexo class tokens like "hljs python" or "highlight c"
    for (const token of attrs.split(/\s+/)) {
      const lower = token.trim().toLowerCase();
      if (KNOWN_LANG_LABELS.has(lower)) return lower;
    }
    const prev = preEl?.previousElementSibling;
    if (prev?.textContent) {
      const candidate = prev.textContent.trim().toLowerCase();
      if (KNOWN_LANG_LABELS.has(candidate)) return candidate;
    }
    return "";
  }

  function extractPreCodeText(preEl) {
    const clone = preEl.cloneNode(true);
    for (const gutter of clone.querySelectorAll(
      ".hljs-ln-numbers, .line-numbers-rows, .line-numbers-wrapper, .gutter, .enlighter-toolbar, .code-snippet__line-index, .hljs-button, .pre-numbering, button"
    )) {
      gutter.remove();
    }
    // WeChat code snippet stores each line in <code> inside .code-snippet__code
    const wxLines = clone.querySelectorAll(".code-snippet__code > code, .code-snippet__code li");
    if (wxLines.length > 0) {
      return [...wxLines].map((ln) => (ln.textContent || "").replace(/\r?\n/g, "")).join("\n").replace(/^\n+|\n+$/g, "");
    }
    const lineNodes = clone.querySelectorAll("li, tr, .enlighter-line, .code-line, [data-line], span.line, div.line");
    if (lineNodes.length > 1) {
      return [...lineNodes]
        .map((ln) => (ln.textContent || "").replace(/\r?\n/g, ""))
        .join("\n")
        .replace(/^\n+|\n+$/g, "");
    }
    const codeEl = clone.querySelector("code") || clone;
    const directDivs = [...codeEl.children].filter((c) => c.tagName?.toLowerCase() === "div");
    if (directDivs.length > 1) {
      return directDivs
        .map((d) => (d.textContent || "").replace(/\r?\n/g, ""))
        .join("\n")
        .replace(/^\n+|\n+$/g, "");
    }
    for (const br of codeEl.querySelectorAll("br")) {
      br.replaceWith("\n");
    }
    return (codeEl.textContent || "").replace(/\r\n?/g, "\n").replace(/^\n+|\n+$/g, "");
  }

  function formatLatex(rawTex, isDisplay) {
    let clean = String(rawTex || "").trim().replace(/^\$+|\$+$/g, "").trim();
    // Strip Wikipedia's {\displaystyle ...} wrapper
    const wikiMatch = /^\{\\displaystyle\s+([\s\S]+)\}$/.exec(clean);
    if (wikiMatch) clean = wikiMatch[1].trim();
    if (!clean) return "";
    // Obsidian/KaTeX inline $...$ cannot span multiple lines; promote multiline or \begin{...} to display $$...$$
    const forceDisplay = isDisplay || clean.includes("\n") || /\\begin\{/.test(clean);
    return forceDisplay ? `\n\n$$\n${clean}\n$$\n\n` : `$${clean}$`;
  }

  function extractMathLatex(el) {
    const tag = el.tagName?.toLowerCase();

    // 1. MathJax v2: <script type="math/tex"> or <script type="math/tex; mode=display">
    if (tag === "script") {
      const type = (el.getAttribute("type") || "").toLowerCase();
      if (type.startsWith("math/tex")) {
        return formatLatex(el.textContent || "", type.includes("mode=display"));
      }
      return "";
    }

    // 2. WeChat editors (mdnice / doocs): data-formula="..."
    const dataFormula = el.getAttribute?.("data-formula");
    if (dataFormula?.trim()) {
      const isDisplay = el.classList?.contains("block-equation") || tag === "section" || tag === "div";
      return formatLatex(dataFormula, isDisplay);
    }

    // 3. Zhihu: <span class="ztext-math" data-tex="..."> or data-latex
    const dataTex = el.getAttribute?.("data-tex") || el.getAttribute?.("data-latex");
    if (dataTex?.trim()) {
      const isDisplay =
        dataTex.trim().startsWith("$$") ||
        el.classList?.contains("ztext-math-block") ||
        tag === "div" ||
        /\\begin\{/.test(dataTex);
      return formatLatex(dataTex, isDisplay);
    }

    // 4. KaTeX (CSDN / Juejin / VitePress / Hexo / Hugo) & Wikipedia .mwe-math-element
    if (
      el.classList?.contains("katex-display") ||
      el.classList?.contains("katex--display") ||
      el.classList?.contains("katex") ||
      el.classList?.contains("mwe-math-element")
    ) {
      const ann = el.querySelector('annotation[encoding="application/x-tex"]');
      if (ann?.textContent?.trim()) {
        const isDisplay =
          el.classList.contains("katex-display") ||
          el.classList.contains("katex--display") ||
          Boolean(el.querySelector(".katex-display"));
        return formatLatex(ann.textContent, isDisplay);
      }
    }

    // 5. MathJax v3: <mjx-container>
    if (tag === "mjx-container") {
      const ann = el.querySelector('annotation[encoding="application/x-tex"]');
      if (ann?.textContent?.trim()) {
        return formatLatex(ann.textContent, el.getAttribute("display") === "true");
      }
    }

    // 6. GitHub <math-renderer>
    if (tag === "math-renderer") {
      const ann = el.querySelector('annotation[encoding="application/x-tex"]');
      const raw = ann?.textContent?.trim() || el.textContent?.trim() || "";
      if (raw) {
        const isDisplay = el.classList?.contains("js-display-math") || raw.startsWith("$$");
        return formatLatex(raw, isDisplay);
      }
    }

    // 7. Image-based LaTeX equations (Zhihu legacy eeimg, CSDN latex.csdn.net, CodeCogs)
    if (tag === "img") {
      const src = el.getAttribute("src") || el.getAttribute("data-src") || "";
      if (el.hasAttribute("eeimg") || /zhihu\.com\/equation\?tex=/i.test(src)) {
        const alt = el.getAttribute("alt")?.trim();
        if (alt) return formatLatex(alt, alt.includes("\\\\"));
        try {
          const tex = new URL(src, "https://www.zhihu.com").searchParams.get("tex");
          if (tex) return formatLatex(tex, tex.includes("\\\\"));
        } catch {}
      }
      if (/latex\.csdn\.net\/eq\?/i.test(src) || /codecogs\.com\/(?:gif|svg)\.latex\?/i.test(src)) {
        const alt = el.getAttribute("alt")?.trim();
        if (alt && /[=^_\\]/.test(alt)) return formatLatex(alt, false);
        const qIdx = src.indexOf("?");
        if (qIdx >= 0) {
          try {
            const decoded = decodeURIComponent(src.slice(qIdx + 1));
            if (decoded.trim()) return formatLatex(decoded, false);
          } catch {}
        }
      }
    }

    return null;
  }

  function escapeTableCell(text) {
    return text.replace(/\|/g, "\\|").replace(/\r?\n+/g, "<br>").trim();
  }

  function normalizeMarkdown(md) {
    return md
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n[ \t]+/g, (m) => (m.startsWith("\n  ") ? m : "\n"))
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function convertNodeToMarkdown(node, state) {
    if (node.nodeType === 3) {
      return (node.nodeValue || "").replace(/\u00a0/g, " ").replace(/[\r\n\t ]+/g, " ");
    }
    if (node.nodeType !== 1) return "";

    const el = node;
    const tag = el.tagName.toLowerCase();
    if (state.noiseSelector && el.matches?.(state.noiseSelector)) return "";

    // Math extraction BEFORE generic span/div handling
    const math = extractMathLatex(el);
    if (math !== null) return math;

    // Skip standalone code-language label bar immediately before <pre>
    if (el.nextElementSibling?.tagName?.toLowerCase() === "pre") {
      const label = (el.textContent || "").trim().toLowerCase();
      if (KNOWN_LANG_LABELS.has(label)) return "";
    }

    if (tag === "br") return "\n";
    if (tag === "hr") return "\n\n---\n\n";
    if (tag === "svg") return "";

    if (tag === "img") {
      const src = resolveImageSrc(el, state.baseUrl);
      if (!src) return "";
      const alt = (el.getAttribute("alt") || "").replace(/[\[\]]/g, "").trim();
      if (state.downloadImages) {
        let placeholder = state.urlToPlaceholder.get(src);
        if (!placeholder) {
          placeholder = `clip-img-${state.imageUrls.length}`;
          state.urlToPlaceholder.set(src, placeholder);
          state.imageUrls.push({ placeholder, url: src });
        }
        return `\n\n![[${placeholder}]]\n\n`;
      }
      return `\n\n![${alt}](${src})\n\n`;
    }

    // Hexo code blocks: <figure class="highlight python"><table><tr><td class="gutter">...</td><td class="code"><pre>...</pre></td></tr></table></figure>
    if (
      (tag === "figure" && el.classList?.contains("highlight")) ||
      (tag === "table" && Boolean(el.querySelector("td.code pre")))
    ) {
      const codePre = el.querySelector("td.code pre") || el.querySelector("pre");
      if (codePre) {
        const lang = detectCodeLang(codePre.querySelector("code"), el) || detectCodeLang(codePre.querySelector("code"), codePre);
        const cleanCode = extractPreCodeText(codePre);
        if (cleanCode) return `\n\n\`\`\`${lang}\n${cleanCode}\n\`\`\`\n\n`;
      }
    }

    if (tag === "pre" || el.classList?.contains("enlighter-default") || el.classList?.contains("code-snippet__fix")) {
      const codeEl = el.querySelector("code");
      const lang = detectCodeLang(codeEl, el);
      const cleanCode = extractPreCodeText(el);
      if (!cleanCode) return "";
      return `\n\n\`\`\`${lang}\n${cleanCode}\n\`\`\`\n\n`;
    }

    if (tag === "code") {
      const text = (el.textContent || "").replace(/\r?\n/g, " ").trim();
      if (!text) return "";
      return text.includes("`") ? `\`\` ${text} \`\`` : `\`${text}\``;
    }

    if (tag === "table") {
      const rows = [...el.querySelectorAll("tr")];
      if (!rows.length) return "";
      const matrix = rows.map((tr) => {
        const cells = [];
        for (const cell of tr.querySelectorAll("th, td")) {
          const text = escapeTableCell(normalizeMarkdown(childrenToMarkdown(cell, state)));
          cells.push(text);
          const span = Math.max(1, Math.min(10, Number(cell.getAttribute("colspan") || 1)));
          for (let k = 1; k < span; k++) cells.push("");
        }
        return cells;
      }).filter((r) => r.length > 0);
      if (!matrix.length) return "";
      const cols = Math.max(...matrix.map((r) => r.length));
      const padRow = (r) => Array.from({ length: cols }, (_, i) => r[i] || "");
      const header = padRow(matrix[0]);
      const sep = Array.from({ length: cols }, () => "---");
      const bodyRows = matrix.slice(1).map(padRow);
      const lines = [
        `| ${header.join(" | ")} |`,
        `| ${sep.join(" | ")} |`,
        ...bodyRows.map((r) => `| ${r.join(" | ")} |`)
      ];
      return `\n\n${lines.join("\n")}\n\n`;
    }

    if (/^h[1-6]$/.test(tag)) {
      const level = Number(tag[1]);
      const text = childrenToMarkdown(el, state).replace(/\s+/g, " ").replace(/\s*[¶#]+$/, "").trim();
      if (!text) return "";
      return `\n\n${"#".repeat(level)} ${text}\n\n`;
    }

    if (tag === "blockquote") {
      const inner = normalizeMarkdown(childrenToMarkdown(el, state));
      if (!inner) return "";
      // Unwrap decorative blockquotes that only wrap a single fenced code block
      // so Obsidian Live Preview renders syntax highlighting cleanly.
      if (/^```[\s\S]*\n```$/.test(inner) && (inner.match(/^```/gm) || []).length === 2) {
        return `\n\n${inner}\n\n`;
      }
      const quoted = inner.split("\n").map((line) => (line.trim() ? `> ${line}` : ">")).join("\n");
      return `\n\n${quoted}\n\n`;
    }

    if (tag === "ul" || tag === "ol") {
      const items = [...el.children].filter((c) => c.tagName.toLowerCase() === "li");
      if (!items.length) return "";
      const lines = items.map((li, idx) => {
        const prefix = tag === "ol" ? `${idx + 1}. ` : "- ";
        const text = normalizeMarkdown(childrenToMarkdown(li, state)).replace(/\n/g, "\n  ");
        return text ? `${prefix}${text}` : "";
      }).filter(Boolean);
      return `\n\n${lines.join("\n")}\n\n`;
    }

    if (tag === "a") {
      if (state.unwrapSelector && el.matches?.(state.unwrapSelector)) {
        return childrenToMarkdown(el, state);
      }
      const href = el.getAttribute("href")?.trim() || "";
      const inner = childrenToMarkdown(el, state).replace(/\s*\n+\s*/g, " ").trim();
      if (!inner) return "";
      if (!href || href.startsWith("javascript:") || href.startsWith("#")) return inner;
      let absHref = href;
      try { absHref = new URL(href, state.baseUrl).href; } catch {}
      if (inner.startsWith("![")) return inner;
      return `[${inner}](${absHref})`;
    }

    if (tag === "strong" || tag === "b") {
      const inner = childrenToMarkdown(el, state).trim();
      return inner ? `**${inner}**` : "";
    }

    if (tag === "em" || tag === "i") {
      const inner = childrenToMarkdown(el, state).trim();
      return inner ? `*${inner}*` : "";
    }

    if (tag === "del" || tag === "s") {
      const inner = childrenToMarkdown(el, state).trim();
      return inner ? `~~${inner}~~` : "";
    }

    const inner = childrenToMarkdown(el, state);
    if (["p", "div", "section", "figure", "figcaption"].includes(tag)) {
      const trimmed = inner.trim();
      return trimmed ? `\n\n${trimmed}\n\n` : "";
    }
    return inner;
  }

  function childrenToMarkdown(el, state) {
    let out = "";
    for (const child of el.childNodes) {
      out += convertNodeToMarkdown(child, state);
    }
    return out;
  }

  function extractBilibiliVideo(doc, meta, state) {
    const bvMatch = /\/video\/(BV[0-9A-Za-z]+)/i.exec(meta.url);
    const bvid = bvMatch ? bvMatch[1] : "";
    const pageNum = (() => {
      try { return new URL(meta.url).searchParams.get("p") || "1"; } catch { return "1"; }
    })();
    const coverRaw =
      doc.querySelector('meta[itemprop="image"]')?.getAttribute("content") ||
      doc.querySelector('meta[property="og:image"]')?.getAttribute("content") ||
      "";
    const coverUrl = coverRaw ? (coverRaw.startsWith("//") ? `https:${coverRaw}` : coverRaw) : "";
    const pubDate = doc.querySelector(".pubdate-ip-text, .pubdate-text")?.textContent?.trim() || "";
    const viewCount = doc.querySelector(".view-text")?.textContent?.trim() || "";
    const desc = doc.querySelector(".basic-desc-info .desc-info-text, .desc-info-text")?.textContent?.trim() || "";

    const parts = [];
    if (bvid) {
      parts.push(`<iframe src="https://player.bilibili.com/player.html?bvid=${bvid}&p=${encodeURIComponent(pageNum)}&high_quality=1&danmaku=0&autoplay=0" scrolling="no" frameborder="no" allowfullscreen="true" style="width: 100%; aspect-ratio: 16 / 9; border-radius: 8px;"></iframe>`);
    } else if (coverUrl) {
      if (state.downloadImages) {
        const placeholder = "clip-img-0";
        state.imageUrls.push({ placeholder, url: coverUrl });
        parts.push(`![[${placeholder}]]`);
      } else {
        parts.push(`![](${coverUrl})`);
      }
    }
    const infoLines = [
      `> [!info] 视频信息`,
      `> - **链接**：[打开 B 站原视频](${meta.url})`
    ];
    if (meta.author) infoLines.push(`> - **UP 主**：${meta.author}`);
    if (pubDate) infoLines.push(`> - **发布时间**：${pubDate}`);
    if (viewCount) infoLines.push(`> - **播放量**：${viewCount}`);
    parts.push(infoLines.join("\n"));

    if (desc) parts.push(`## 视频简介\n\n${desc}`);

    const episodes = [...doc.querySelectorAll(".video-pod__list .title-txt, .list-box li .part, .multip .title")]
      .map((el) => el.textContent?.trim())
      .filter(Boolean);
    if (episodes.length > 1) {
      parts.push(`## 分 P 目录（共 ${episodes.length} 集）\n\n${episodes.map((ep, i) => `- [ ] P${i + 1} ${ep}`).join("\n")}`);
    }
    parts.push("## 观看笔记\n\n- ");
    return parts.join("\n\n");
  }

  function extractYouTubeVideoId(urlStr) {
    try {
      const u = new URL(urlStr);
      if (u.hostname === "youtu.be") return u.pathname.replace(/^\/+/, "").split("/")[0] || "";
      if (u.pathname.startsWith("/shorts/")) return u.pathname.split("/")[2] || "";
      return u.searchParams.get("v") || "";
    } catch {
      return "";
    }
  }

  function parseTimestampToSeconds(ts) {
    const parts = ts.split(":").map(Number);
    if (parts.some((n) => Number.isNaN(n))) return 0;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return 0;
  }

  function extractYouTubeVideo(doc, meta, state) {
    const videoId = extractYouTubeVideoId(meta.url);
    const coverUrl =
      doc.querySelector('meta[property="og:image"]')?.getAttribute("content")?.trim() ||
      (videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : "");
    // Only grab the actual description text node — NOT the whole #description-inline-expander
    // which also includes chapters carousel, mentioned people, podcast cards, transcript button, etc.
    const rawDesc =
      doc.querySelector("#description-inline-expander #attributed-snippet-text")?.textContent?.trim() ||
      doc.querySelector("#description-inline-expander > yt-attributed-string")?.textContent?.trim() ||
      doc.querySelector("#description-inline-expander .ytd-text-inline-expander yt-attributed-string")?.textContent?.trim() ||
      doc.querySelector('meta[name="description"]')?.getAttribute("content")?.trim() ||
      "";
    const desc = rawDesc
      .replace(/\r\n?/g, "\n")
      .replace(/(?:\s*…\s*更多|\s*\.\.\.\s*more)\s*$/i, "")
      .trim();

    const parts = [];
    if (videoId) {
      parts.push(`<iframe src="https://www.youtube.com/embed/${encodeURIComponent(videoId)}" title="YouTube video player" frameborder="0" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" allowfullscreen style="width: 100%; aspect-ratio: 16 / 9; border-radius: 8px;"></iframe>`);
    } else if (coverUrl) {
      if (state.downloadImages) {
        const placeholder = "clip-img-0";
        state.imageUrls.push({ placeholder, url: coverUrl });
        parts.push(`![[${placeholder}]]`);
      } else {
        parts.push(`![](${coverUrl})`);
      }
    }

    const infoLines = [
      `> [!info] 视频信息`,
      `> - **链接**：[打开 YouTube 原视频](${meta.url})`
    ];
    if (meta.author) infoLines.push(`> - **频道**：${meta.author}`);
    if (meta.publishedAt) infoLines.push(`> - **发布时间**：${meta.publishedAt}`);
    parts.push(infoLines.join("\n"));

    // Extract chapters from YouTube's structured chapter cards first, then fallback to description timestamps
    const chapters = [];
    const seenChapterKeys = new Set();
    for (const card of doc.querySelectorAll("ytd-macro-markers-list-item-renderer")) {
      const label = card.querySelector("h4.macro-markers, #details h4")?.textContent?.trim();
      const ts = card.querySelector("#time")?.textContent?.trim();
      if (!label || !ts || !/^(?:\d{1,2}:)?\d{1,2}:\d{2}$/.test(ts)) continue;
      const key = `${ts}|${label}`;
      if (seenChapterKeys.has(key)) continue;
      seenChapterKeys.add(key);
      const sec = parseTimestampToSeconds(ts);
      const jumpUrl = videoId ? `https://www.youtube.com/watch?v=${videoId}&t=${sec}s` : meta.url;
      chapters.push(`- [ ] [${ts}](${jumpUrl}) ${label}`);
    }
    if (!chapters.length) {
      for (const line of desc.split("\n")) {
        const m = /^\s*((?:\d{1,2}:)?\d{1,2}:\d{2})\s+[-–—:]?\s*(.+)$/.exec(line);
        if (m) {
          const ts = m[1];
          const label = m[2].trim();
          const sec = parseTimestampToSeconds(ts);
          const jumpUrl = videoId ? `https://www.youtube.com/watch?v=${videoId}&t=${sec}s` : meta.url;
          chapters.push(`- [ ] [${ts}](${jumpUrl}) ${label}`);
        }
      }
    }
    if (chapters.length >= 2) {
      parts.push(`## 视频章节（共 ${chapters.length} 节）\n\n${chapters.join("\n")}`);
    }

    if (desc) {
      parts.push(`## 视频简介\n\n${desc}`);
    }

    parts.push("## 观看笔记\n\n- ");
    return parts.join("\n\n");
  }

  function extractXiaohongshu(doc, meta, state) {
    const parts = [];
    const seenUrls = new Set();
    const imgSelectors = [
      ".swiper-slide:not(.swiper-slide-duplicate) img",
      ".note-slider-img",
      ".media-container img"
    ];
    for (const sel of imgSelectors) {
      const imgs = doc.querySelectorAll(sel);
      if (!imgs.length) continue;
      for (const img of imgs) {
        const src = resolveImageSrc(img, state.baseUrl);
        if (!src || seenUrls.has(src)) continue;
        seenUrls.add(src);
        if (state.downloadImages) {
          const placeholder = `clip-img-${state.imageUrls.length}`;
          state.urlToPlaceholder.set(src, placeholder);
          state.imageUrls.push({ placeholder, url: src });
          parts.push(`![[${placeholder}]]`);
        } else {
          parts.push(`![](${src})`);
        }
      }
      if (seenUrls.size > 0) break;
    }

    const descEl =
      doc.querySelector("#detail-desc .note-text") ||
      doc.querySelector("#detail-desc") ||
      doc.querySelector(".note-content .desc");
    if (descEl) {
      const bodyMd = normalizeMarkdown(convertNodeToMarkdown(descEl.cloneNode(true), state));
      if (bodyMd) parts.push(bodyMd);
    }

    return parts.join("\n\n");
  }

  function extractStackOverflow(doc, state) {
    const parts = [];
    const qBody = doc.querySelector(".question .s-prose, #question .s-prose");
    if (qBody) {
      parts.push(`## Question\n\n${normalizeMarkdown(convertNodeToMarkdown(qBody.cloneNode(true), state))}`);
    }
    const bestAnswer =
      doc.querySelector(".answer.accepted-answer .s-prose") ||
      doc.querySelector(".answer .s-prose");
    if (bestAnswer) {
      parts.push(`## Top Answer\n\n${normalizeMarkdown(convertNodeToMarkdown(bestAnswer.cloneNode(true), state))}`);
    }
    return parts.join("\n\n");
  }

  function extractDocument(doc, urlStr, options = {}) {
    const { mode = "article", downloadImages = true, win } = options;
    const adapter = pickAdapter(urlStr);
    const meta = pickSiteMeta(doc, urlStr, win);
    if (options.bookCard && meta.bookMeta) {
      const intro = doc.querySelector("#link-report .all .intro") || doc.querySelector("#link-report .intro") || doc.querySelector("#link-report");
      const paragraphs = Array.from(intro?.querySelectorAll("p") || [], p => p.textContent.trim()).filter(Boolean);
      const markdown = paragraphs.join("\n\n") || intro?.textContent.trim() || doc.querySelector('meta[name="description"]')?.content || "";
      return { ...meta, markdown, imageUrls: [] };
    }
    const noiseList = [...COMMON_NOISE_SELECTORS, ...(adapter.noiseSelectors || [])];
    const state = {
      baseUrl: urlStr,
      downloadImages,
      imageUrls: [],
      urlToPlaceholder: new Map(),
      noiseSelector: noiseList.join(","),
      unwrapSelector: adapter.unwrapSelectors?.length ? adapter.unwrapSelectors.join(",") : ""
    };

    let markdown = "";
    if (mode === "selection" && win?.getSelection) {
      const sel = win.getSelection();
      if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
        const wrapper = doc.createElement("div");
        for (let i = 0; i < sel.rangeCount; i++) {
          wrapper.appendChild(sel.getRangeAt(i).cloneContents());
        }
        markdown = normalizeMarkdown(convertNodeToMarkdown(wrapper, state));
      }
    }

    if (mode === "selection" && !markdown) throw new Error("未检测到可剪藏的选区，请重新选择正文");
    if (!markdown) {
      if (adapter.isBilibiliVideo) {
        markdown = extractBilibiliVideo(doc, meta, state);
      } else if (adapter.isYouTubeVideo) {
        markdown = extractYouTubeVideo(doc, meta, state);
      } else if (adapter.isXiaohongshu) {
        markdown = extractXiaohongshu(doc, meta, state);
      } else if (adapter.isStackOverflow) {
        markdown = extractStackOverflow(doc, state);
      } else {
        let root = null;
        for (const sel of adapter.contentSelectors || []) {
          const candidate = doc.querySelector(sel);
          if (candidate && (candidate.textContent || "").trim().length > 40) {
            root = candidate.cloneNode(true);
            break;
          }
        }
        if (!root) root = (doc.body || doc.documentElement).cloneNode(true);
        markdown = normalizeMarkdown(convertNodeToMarkdown(root, state));
      }
    }

    return {
      ...meta,
      markdown,
      imageUrls: state.imageUrls
    };
  }

  const api = {
    SITE_ADAPTERS,
    cleanUrl,
    pickAdapter,
    pickSiteMeta,
    extractDocument
  };

  globalScope.TeamCoreClipperEngine = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : window);
