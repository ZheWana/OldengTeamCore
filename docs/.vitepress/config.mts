import { defineConfig } from "vitepress";

export default defineConfig({
  base: process.env.VITEPRESS_BASE || "/",
  lang: "zh-CN",
  title: "Oldeng Team Core",
  description: "面向小型团队的 Obsidian 协作同步、共读书房与三件套工具使用指南",
  cleanUrls: true,
  lastUpdated: true,
  // VitePress also indexes untracked Markdown files outside the sidebar.
  srcExclude: ["**/*-m[0-9]*.md", "**/regression-*.md", "**/internal/**"],
  transformHead: ({ siteData }) => [
    ["link", { rel: "icon", href: `${siteData.base}images/logo.png` }]
  ],
  themeConfig: {
    logo: "/images/logo.png",
    siteTitle: "Oldeng Team Core",
    nav: [
      { text: "快速上手", link: "/guide/quick-start" },
      { text: "共读书房", link: "/guide/reading-flow" },
      { text: "配套工具", items: [
        { text: "浏览器剪藏（OldengClipper）", link: "/guide/browser-clipper" },
        { text: "QQ 机器人（灵感收件箱）", link: "/guide/qq-inbox" }
      ]},
      { text: "手机端", link: "/guide/mobile-experience" },
      { text: "常见问题", link: "/guide/faq" },
      { text: "更新日志", link: "/changelog" }
    ],
    sidebar: [
      {
        text: "新人上车",
        items: [
          { text: "概览与导航", link: "/" },
          { text: "5 分钟快速上手", link: "/guide/quick-start" },
          { text: "管理员：服务器搭建与首次建库", link: "/guide/server-setup" }
        ]
      },
      {
        text: "日常怎么玩",
        items: [
          { text: "写笔记与团队同步", link: "/guide/daily-writing" },
          { text: "拖书进架与共读长文", link: "/guide/reading-flow" },
          { text: "看板与大纲脑图", link: "/guide/kanban-and-mindmap" },
          { text: "揣进手机通勤读", link: "/guide/mobile-experience" },
          { text: "放 AI 进库干活", link: "/guide/ai-workflow" }
        ]
      },
      {
        text: "配套工具",
        items: [
          { text: "浏览器剪藏（OldengClipper）", link: "/guide/browser-clipper" },
          { text: "QQ 机器人（灵感收件箱）", link: "/guide/qq-inbox" }
        ]
      },
      {
        text: "排障与演进",
        items: [
          { text: "踩坑排障速查（FAQ）", link: "/guide/faq" },
          { text: "更新日志", link: "/changelog" }
        ]
      }
    ],
    outline: {
      level: [2, 3],
      label: "本页目录"
    },
    docFooter: {
      prev: "上一篇",
      next: "下一篇"
    },
    lastUpdated: {
      text: "最后更新于"
    },
    darkModeSwitchLabel: "深浅主题",
    sidebarMenuLabel: "目录",
    returnToTopLabel: "回到顶部",
    search: {
      provider: "local",
      options: {
        translations: {
          button: { buttonText: "搜索文档", buttonAriaLabel: "搜索文档" },
          modal: {
            noResultsText: "没有找到相关内容",
            resetButtonTitle: "清除查询条件",
            footer: { selectText: "选择", navigateText: "切换", closeText: "关闭" }
          }
        }
      }
    },
    socialLinks: [
      { icon: "github", link: "https://github.com/ZheWana/OldengTeamCore" }
    ],
    footer: {
      message: "基于 MIT 协议开源 · Obsidian 插件 + OldengClipper + QQ 灵感收件箱",
      copyright: "Copyright © 2026 Oldeng Team Core"
    }
  }
});
