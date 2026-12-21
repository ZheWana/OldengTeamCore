<h1 align="center">Oldeng Team Core</h1>

<div align="center">

Obsidian knowledge-base synchronization for small teams

[![Obsidian Downloads](https://img.shields.io/badge/dynamic/json?logo=obsidian&color=%23483699&label=Obsidian%20downloads&query=%24%5B%22team-core%22%5D.downloads&url=https%3A%2F%2Fraw.githubusercontent.com%2Fobsidianmd%2Fobsidian-releases%2Fmaster%2Fcommunity-plugin-stats.json)](https://obsidian.md/plugins?id=team-core)
[![Latest Release](https://img.shields.io/github/v/release/ZheWana/OldengTeamCore?label=release)](https://github.com/ZheWana/OldengTeamCore/releases/latest)
[![CI](https://github.com/ZheWana/OldengTeamCore/actions/workflows/ci.yml/badge.svg)](https://github.com/ZheWana/OldengTeamCore/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/github/license/ZheWana/OldengTeamCore)](./LICENSE)

[中文](./README.md) | English

</div>

Oldeng Team Core synchronizes shared Markdown notes and plugin configuration through Git and stores team attachments in S3-compatible storage or WebDAV. Desktop and mobile users can sync, view history, resolve conflicts, and recover files.

> [!IMPORTANT]
> **AI development disclosure**
>
> This plugin was developed entirely by AI, including its source code, tests, documentation, and automation workflows. Human participation is limited to requirements, product decisions, deployment authorization, and acceptance testing.

## Quick Start

**Setting up a new team?** Follow the [server setup guide (Chinese)](docs/guide/server-setup.md) to prepare a private Git repository and an S3 bucket or WebDAV directory. One administrator initializes the empty repository. Everyone else imports it into an empty local vault. The encrypted configuration service is optional.

### Installation

1. Open Obsidian **Settings → Community plugins → Browse**.
2. Search for **Oldeng Team Core**, then install and enable it.
3. Open **Settings → Oldeng Team Core** and use the top **Personal Identity & Quick Config** section:
   - **Encrypted Remote Config**: enter your Git username, team password, configuration URL and team passphrase, then select **Pull from server**;
   - **Or offline import**: paste the `tc1.` configuration string supplied by an administrator, click **Import**, and verify your `username`.
4. If your team uses individual Git passwords or tokens, re-enter yours after importing the settings. Select **Import from remote** in an empty vault. If prompted to reset an existing vault, cancel and check its contents first.

Normal use does not require the command palette. Select the Team Core status item in Obsidian's bottom-right status bar to start a bidirectional sync. Automatic synchronization is disabled by default and can be enabled in settings.

> [!WARNING]
> **Sync is bidirectional. Small deletions can sync without a prompt.** Before syncing, run **Open Local Changes** (`打开本地修改`), select **Undo** (`撤销`) on the affected note and confirm. This restores its last synced version. If a deletion prompt is already open, select **Undo deletion** (`撤回删除`) and confirm the restoration at the bottom. Any remaining deletions will still sync. For a new file that never synced, check the trash or a backup.

If the Community Plugins directory is unavailable, download the matching `main.js`, `manifest.json`, and `styles.css` from [GitHub Releases](https://github.com/ZheWana/OldengTeamCore/releases) and place them in:

```text
<Vault>/.obsidian/plugins/team-core/
```

## Core Features

### Note synchronization

- Batches, commits, fetches, merges, and pushes Markdown files through standard Git Smart HTTP.
- Adjust paragraph spacing under **Editing and views → Paragraph spacing** (`正文段间距`). This changes the display on this device without editing the note.
- Reconciles a non-fast-forward race with a bounded fetch/merge retry and never force-pushes automatically.
- Shows phase, current item, and numeric progress in the desktop status bar and a mobile progress modal.
- Provides explicit initialization, remote import, local reset, and destructive remote test-reset workflows.

### Attachment synchronization

- Keeps `assets/` outside Git and uploads team attachments as `tc-sha256-<sha256>.<extension>` to S3-compatible storage or WebDAV.
- Tracks only `.team/assets-manifest.json` in Git, commits the manifest after uploads succeed, and prunes `assets/` during status scans when no legacy asset is tracked.
- Downloads attachments on demand by default. Use **Download all attachments** in plugin settings to fetch them in advance.
- Downloads public attachments larger than 2 MiB in 2 MiB ranges, fetching up to three at once and writing them in order to a temporary file. Installation follows SHA-256 verification.
- Provides attachment auditing, orphan cleanup, and normalization of existing attachments.
- Hides `assets/`, `私人笔记/assets/`, and local `AGENTS.md` from Obsidian's file explorer.

### Dashboard and history

- Shows local article and attachment totals, a full-year contribution wall, and document author distribution.
- Lists recently saved Markdown files using local modification time, with `置顶-` pinning, pagination, and refresh.
- Provides a separate paginated commit-history view with file-path search.
- Decorates open note titles with file authors (untouched initial bulk imports show as `待认领`); hover and click the inline author label to quickly claim or edit ownership.
- Maps Git author names to team display names without rewriting Git history.

### AI collaboration and safety guardrails

- **Local MCP bridge (desktop)**: listens on `127.0.0.1`, preferring port `27124`. The 25 tools cover note access, search, link-safe moves, attachments, history, single-file undo, sync, inline replies and edit proposals. Inline proposals require acceptance; direct write tools can apply changes without that preview.
- **Permissions**: the bridge, write/sync permission and private-note access are on by default. A connected client can read private drafts. Writing to them requires both permissions. These settings govern the bridge, not the client's own filesystem access.
- **Inline AI**: use an external MCP client or stream responses from a local CLI in the editor and reader. A local client can use a cloud model, so selections, conversation context or PDF crops may be sent to the model provider.
- **Shared team AI rules**: edits `.team/agents-rules.md` in Settings and automatically synthesizes local-only `AGENTS.md` (git-ignored, preserving personal sections outside the managed block).
- **Multi-layer hard guardrails**: installs `.git/hooks/{pre-commit, pre-push, reference-transaction}` to block external Git CLI mutations with actionable Agent guidance; enforces real-time image link validation, anti-truncation checks, and a 60s burst circuit breaker on public MCP writes (while letting private drafting and publishing flow freely); runs a Pre-Sync Gate blocking corrupted `.team/*.json`, private-link leaks, leaked credentials, raw images, junk files, and oversized binaries; and verifies admin permission before remote reset/init operations.

### Browser Web Clipper Extension (OldengClipper)

Ships with a zero-dependency Chrome/Edge Manifest V3 extension **OldengClipper** ([`clipper-extension/`](./clipper-extension)), packaged as `OldengClipper-<version>.zip` on every [GitHub Release](https://github.com/ZheWana/OldengTeamCore/releases):

1. Unzip the archive, open `chrome://extensions` (or `edge://extensions`), enable **Developer mode**, and click **Load unpacked** on the extracted folder.
2. With desktop Obsidian open, click the blue crystal toolbar icon for **zero-config local connection** (auto-authenticated for browser extension origins while rejecting arbitrary websites).
3. **Highlights**: live fuzzy-searchable public/private Vault folder tree; CORS-free background image localization into content-addressed `assets/tc-sha256-*`; **22 built-in site adapters** (WeChat, Zhihu Column/Answer, CSDN, Cnblogs, Juejin, SegmentFault, OSChina, Geekbang/InfoQ, Aliyun/Tencent Cloud, Bilibili Video/Column, YouTube, Xiaoheihe, Xiaohongshu, Sspai, Douban, GitHub, Stack Overflow, Medium/Substack, Dev.to, and WordPress/Hexo/Hugo/VitePress/MDX blogs); lossless extraction of 8 LaTeX math engines and `published_at` dates; embedded responsive `iframe` players for Bilibili and YouTube; and one-click insertion of the clipped note link into any Kanban column or note heading.

### Bookshelves and reading

- Read EPUBs and PDFs on desktop and mobile. `私人笔记/阅读记录.md` gathers your progress and reading time, including older records. Private sync merges each book separately. Sharing a book card keeps your progress private.
- On desktop, open a local book for temporary reading without importing it. Progress stays on this device. **Add to bookshelf** copies an external file to your private shelf and keeps the original. Windows users can also register a File Explorer context menu.

### Encrypted remote config and inbox pull

- **Encrypted remote config**: the username and team password authenticate the HTTPS request. A separate passphrase encrypts and decrypts the configuration locally using `PBKDF2-SHA256 + AES-256-GCM`. Members who can decrypt the package can see its shared credentials.
- **Configurable remote inbox pull**: pulls captured ideas from an optional companion API on startup, every 5 minutes, on window focus (15s debounce), on sync, and via command palette. Members can pick any target note under `私人笔记/` in Settings, which automatically scans Kanban columns or Markdown headings—inserting clean cards into the chosen column for Kanban boards or Obsidian callouts under the chosen heading / end of file for standard notes.

### Knowledge base mindmap, outline mindmap writing, and Markdown Kanban

- **Outline mindmap writing view (lossless Markdown)**: switch any `.md` note into a keyboard-first outline mindmap via the top-right header icon or file menu—ideal for drafting step-by-step tutorials by organizing headings and screenshots first, then switching back to Markdown to write prose. Supports XMind-style mouse-free controls (`Enter` sibling, `Tab` child, `Space` or direct typing with full CJK IME support, `Shift+Enter` body prose, `Ctrl+V` inline image paste that automatically derives visual image child cards, `Alt+Arrows` reorder/reparent, `/` anchored collapse/expand, `Ctrl+E` switch back to Markdown), a context-aware top-left shortcut HUD, and high-DPI SVG export.
- **Knowledge base mindmap**: native SVG mindmap view with cursor-anchored zoom, smooth panning, live search & focus, right-click subfolder focus, a private-notes visibility toggle, and full keyboard navigation (`Arrows`, `Space`, `Enter`, `0`).
- **Markdown Kanban view**: pure Markdown-backed board view (compatible with `kanban-plugin:` and `team-core-board:` frontmatter) supporting **Board / List / Table** modes, draggable lane widths, and one-click switch to Markdown source. Includes cross-lane drag-and-drop, a native Obsidian Live Preview card editor modal (`Ctrl+N` quick add, guarded against external sync overwrites), `#tag` filtering, multi-note task/char progress trackers, archiving, direct inbox pulling, and one-click promotion of a card into a standalone note linked via `[[wikilink]]`.
- **One-step `[[` creation & unified Git Diff**: typing `[[` with zero matches offers direct `Create & link` note creation, with second-`Tab` folder expansion; Local Changes and Commit History feature flicker-free in-place refresh and a GitHub-style unified Diff modal.

### Shared plugins

- Selects trusted community plugin folders through an in-plugin allowlist editor.
- Synchronizes each selected plugin's `main.js`, `manifest.json`, `styles.css`, `data.json`, and other directory contents.
- Synchronizes enabled state for shared plugins while preserving every member's personal plugins and enabled state.
- Shows a persistent restart modal after shared plugin files or state change; desktop users can relaunch Obsidian directly.

### Conflicts and diagnostics

- Includes a three-way conflict editor for choosing local, remote, custom, or deleted results.
- Creates a standard two-parent merge commit after conflicts are resolved, then resumes normal synchronization.
- Retains the latest 800 redacted diagnostic entries with synchronization and attachment-transfer boundaries.
- Exports diagnostics as JSON under `私人笔记/`. It stays out of team Git but can sync to personal storage if private sync is enabled.

## Architecture

```text
Obsidian Vault
  └─ Oldeng Team Core
      ├─ Shared Markdown, plugin settings and attachment manifest → team Git
      ├─ assets/ → team S3 or WebDAV
      └─ 私人笔记/ → local by default, optional personal S3 or WebDAV
```

Attachment changes follow a fixed order:

```text
Scan and calculate SHA-256
  → Ensure the object is uploaded
  → Update the attachment manifest
  → Commit Markdown and manifest
  → Push Git
```

This prevents a published Git commit from referencing an attachment that is not yet available. Normal synchronization is incremental; an attachment whose hash is already available is not uploaded again.

## Private Notes

The exact root folder `私人笔记/` and its attachments stay out of team Git and team attachment storage. They stay on this device by default. Enable private sync with your own S3 or WebDAV storage to use them on other devices. A similarly named path such as `私人笔记备份/` is public and syncs with the team.

When Markdown files move between public and private areas, Team Core moves exclusively referenced attachments and rewrites their links. If another note still references an attachment, the shared copy is preserved.

> [!NOTE]
> Moving a shared note back to the private folder cannot erase Git history or recall copies already downloaded by teammates.

## Synchronization and Recovery Boundaries

Routine sync checks the team remote first. It skips redundant fetches and pushes when nothing changed. Local commits awaiting push still appear as local changes after a restart. Manual operations run in order; automatic sync waits for the next idle window if busy.

Joint sync records each result separately. **Public synced · Private offline** means the team update completed. Retry **Sync private notes** when personal storage is available. A private retry also preserves any unresolved public conflict. After an interruption, let recovery run first. If newer edits or inconsistent recovery records block it, back up the edits outside the vault before proceeding.

| Scenario | Action | Remote effect |
|---|---|---|
| Normal creation, editing, or intentional deletion | Select the bottom-right status item | Pushes local edits and deletions |
| Unsynced deletion of a previously synced note | Open Local Changes → Undo on that file | None; restores only that file |
| Deletion already synced | Locate the deletion in Commit History and ask the maintainer to restore the previous version | Sync after restoring |
| Rebuild the local public vault | Back up outside the vault and check that the prompt says private notes and sync history are preserved | Remote data is preserved |
| Ordinary content conflict | Use the built-in conflict editor | Creates a merge commit after resolution |
| Clear a test remote | Test: clear remote Git and public attachments | Deletes remote Git `main` and managed team attachments |

**Reset local vault and resynchronize** rebuilds public content and Git metadata only. Public initialization, import and reset preserve private files, sync history and personal storage. **Sync together with the public vault** applies to routine sync. Only a separately confirmed **Reset private notes and resynchronize** replaces local private edits and removes private files that exist only on this device.

**Still on 0.3.1?** A public reset can also reset private notes in that version. Back up unsynced files outside the vault and turn off **Sync together with the public vault** before resetting. Toggling the main private sync switch clears sync history in that version.

Remote clearing is for backed-up test data only. Git and attachment deletion can succeed or fail independently.

## Configuration and Security

Requirements:

- Obsidian `1.12.3` or later;
- a standard Git Smart HTTP repository with Basic authentication;
- a private S3-compatible bucket or WebDAV directory;
- team members authorized for the same Git repository and team attachment storage.

The `tc1.` team configuration string includes the Git password, S3/WebDAV credentials and author display mappings. Import preserves the local username and auto-sync toggle but replaces the team password. The `tcp1.` private configuration includes personal storage credentials and the joint sync preference. Both formats are compressed, **not encrypted**. Treat them as passwords.

Sync contacts the configured Git server and attachment storage, plus personal storage for private sync. Other requests can include team configuration, inbox retrieval, and book metadata lookups by title or ISBN (Douban, Open Library and Google Books). AI clients may contact their own model providers. The plugin contains no telemetry or ads. Team Core stores its credentials locally in `.obsidian/plugins/team-core/data.json` and excludes them from team Git.

## Development

```bash
npm install
npm run dev
npm run check
npm run docs:check
```

Production output is written to `dist/`. `npm run check` runs the production build, TypeScript, Vitest, ESLint, Stylelint, and the Obsidian plugin validator.

`npm run docs:check` builds the guide and checks internal links, anchors, images, public pages, the search index and release documentation. Update both changelogs and `.github/release-notes/<version>.md` for every release. Pushing a tag that exactly matches `manifest.json`, without a `v` prefix, makes GitHub Actions verify and publish `main.js`, `manifest.json`, and `styles.css`.

See [CHANGELOG.md](./CHANGELOG.md) for release history, [CONTRIBUTING.md](./CONTRIBUTING.md) for contribution guidance, and [SECURITY.md](./SECURITY.md) for security reporting.

## Acknowledgements

- The built-in Markdown Kanban view is inspired by and compatible with the Markdown board format and workflow of [obsidian-kanban](https://github.com/community-archive/obsidian-kanban) (MIT License), implemented cleanly in TypeScript with zero extra third-party dependencies and integrated with Oldeng Team Core's private notes and inbox workflow.

## License

[MIT](./LICENSE) © 2026 ZheWana
