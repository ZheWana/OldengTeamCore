# Changelog

## 0.4.0 - 2026-12-29

- Store authors in public note frontmatter and inbox routes in private boards. Preserve unresolved legacy assignments and local receipts.
- Distribute administrator snapshots through S3 or WebDAV. Keep personal settings on reinstall unless a new override revision is published.
- Track renamed books, restore sleeping reader tabs, add narration controls, and support companion version policy and upgrade notices.

## 0.3.6 - 2026-12-25

- Hide Obsidian mobile's native floating navigation chrome cleanly when the full-screen book reader is active (`data-covers-native-chrome`), restoring edge-to-edge reading space and automatically restoring native navigation on exit.
- Compact the mobile bookshelf header into two slim rows with a collapsible filter drawer so book covers appear immediately on the first screen.

## 0.3.5 - 2026-12-21

- Render `私人笔记/阅读记录.md` as interactive reading cards showing progress, reading time, and last-read timestamps, with one-click jump to continue reading or open the book card.
- Show a centered download progress card when opening uncached public ebooks, with live transfer progress, cancel, and resumable retry; download large ebooks with 2 MiB 3-way concurrent range requests for faster first-open speed.
- Show the mobile sync progress modal immediately on tap, and significantly speed up cold-start local workspace checks by skipping unmanaged `.obsidian` paths and duplicate recovery scans.
- Bypass local HTTP caching on S3 `GET` and `HEAD` requests so consecutive private-note syncs always read the latest remote manifest.

## 0.3.4 - 2026-12-20

- See all library books in `私人笔记/阅读记录.md`, sorted by last read. Progress and time migrate automatically and sync book by book. Turning pages no longer changes book cards.
- Keep layout and opening preferences in each board. If the settings are damaged, open the original Markdown to repair them.
- Keep both versions of conflicting private books, annotations and boards while other notes sync. Reading or layout changes alone no longer bring back deleted notes.
- Retry incomplete mobile writes, save progress in batches, and back up unsynced private files locally before a reset.
- Fix false deletion alerts after interrupted updates. Check that the team library is available before clearing local files for a reset.
- Prevent a stale Git index from bringing back deleted or renamed notes or rolling back edits. Pause sync if a missing file has a unique staged draft.
- Verify local checkpoints before moving drafts and check that Git recorded the commit before reporting a successful sync.
- Retry brief attachment download failures, recover interrupted replacements, and protect files open in background tabs during cache cleanup.

## 0.3.3 - 2026-12-20

- Restore missing EPUB illustrations, tolerate malformed chapter XML and avoid repeated preload notices.
- Share concurrent requests for the same public attachment and resume verified large downloads after interruption. Recheck the manifest, storage target and local edits before installing files.
- Add pause, resume and cancel controls for bulk downloads, plus offline pinning, integrity checks and verified local cache cleanup for public attachments.
- Reuse file hashing, transfer queues, WebDAV requests and range validation across sync paths. Reject queued public migrations after an S3 region change.

## 0.3.2 - 2026-12-19

- Fix a data-loss bug in 0.3.1: public initialization, import and reset no longer touch private files, history or storage, even with joint sync enabled. Private reset requires separate confirmation and a usable remote index.
- Stream large WebDAV uploads over desktop HTTP/1.1 without browser preflight, checking the digest before sending the last chunk. Set up public folders once per upload batch and verify unknown Range totals with HEAD.
- Limit small attachment buffering during scans, reuse S3 signing keys within a batch and check single-part upload bytes against their object hash.
- Inspect the actual Git content before updating the branch, including initial commits and manual merge results. Pause interrupted merges if the working file or staged version has since changed.
- Skip redundant Git transfers and index writes on unchanged vaults, reuse author history, and read the private WebDAV manifest without recreating folders. Retry failed staging and show commits still awaiting push after a restart.
- Serialize sync operations and track public and private results separately. A private retry preserves public conflicts, and public maintenance cannot reuse or authorize a private reset. Resume interrupted public transactions before normal sync.
- Preserve private sync history across toggles and credential changes, recheck edits made while disabled, and stop on unreadable folders or recovery journals. Keep edits arriving during transfers queued.
- Pause private sync on a damaged local history without blocking public sync. A failed attachment transfer no longer moves edits made in a private note back into the public folder.
- Honor private S3 prefixes. Existing users with a non-empty prefix must verify their data at the bucket root and clear the private prefix to continue there. Re-export old configurations after verification. Public test cleanup deletes only managed attachment objects; WebDAV cleanup requires PROPFIND.
- Keep attachment deletions within the reviewed set, preserve pending edits on failed sync, and retire obsolete deletion and recovery records when replacing a public repository.
- Distinguish single-file undo from a full reset, and correct storage and AI permission descriptions.
- Check the published guide, search index, local links, images and release documentation in CI and before packaging a release.

## 0.3.1 - 2026-12-18

- Open local PDFs and EPUBs without importing them first, including from the Windows context menu. Add a file to the private bookshelf when ready.
- Stream replies from local CLI clients in the editor and reader. Restore editor shortcuts after inline AI interaction and add per-device paragraph spacing.
- Merge reading progress per book and separate local runtime state from plugin settings.

## 0.3.0 - 2026-12-16

- Introduce inline AI replies, interactive diagrams, follow-up questions and edit previews. Ask about reading selections or PDF regions and save answers as annotations.
- Improve bridge reconnection and Git index recovery.

## 0.2.2 - 2026-12-16

- Add live collaboration with external AI clients, edit proposals and single-file undo tools. Simplify the mobile Kanban layout.

## 0.2.1 - 2026-12-15

- Add in-book search, reading themes, reading time and safer book removal. Improve large-file loading, sync progress and the mobile reader.

## 0.2.0 - 2026-12-14

- Introduce private and shared bookshelves, PDF and EPUB reading, annotations and shared reading discussions. Improve Kanban interactions, private S3 sync and OldengClipper.

## 0.1.33 - 2026-12-13

- **Lazy Attachments & Move Reliability**:
  - Create parent `assets/` directories before finalizing chunked downloads (`> 8 MiB`) in cold vaults.
  - Silently repair uncached manifest relative attachment links on public-to-public cross-depth moves without downloading remote bytes or blocking offline organization.
  - Materialize and SHA-256 verify missing manifest attachments on demand before copying when privatizing a public note, guarding note updates with `vault.process` against concurrent edits.
  - Handle literal `%` characters safely in `decodeURIComponent`, support Obsidian shortest-path manifest attachment references, and serialize on-demand / full attachment downloads under the sync lock.
- **Inbox Pull Deduplication & Kanban Compatibility**:
  - Unify Kanban detection via `isKanbanBoardFrontmatter` (supporting both `kanban-plugin:` and `team-core-board:`).
  - Track persisted inbox deliveries locally in plugin data (`InboxReceipts`: unbounded pending retries + 200-item confirmed ring buffer) so ACK failures report clearly and retry without duplicating entries or polluting user Markdown files.
- **Author Refresh & Outline Mindmap Load Guard**:
  - Invalidate the author cache and refresh inline author badges when first entering `synced` state after remote initialization, and use `title.ownerDocument.createRange()` for popout window compatibility.
  - Guard `OutlineMindmapView` against stale out-of-order file loads and disable SVG export until the current file finishes loading.
- **Desktop E2E Regression Suite**:
  - Add 7 isolated Windows Obsidian desktop E2E regression scripts (`npm run e2e:*`) and document regression coverage.

## 0.1.32 - 2026-12-08

- Fix private draft publication so the note body is staged for the same sync as its attachment manifest. Moving a public note back to the private folder likewise stages the old public path for removal. Manual sync waits for these local moves to finish staging.
- Preserve Markdown syntax examples in inline code, fenced code blocks, and indented code blocks during attachment scanning, link rewriting, and pre-sync link checks. Real private links and exposed credentials are still checked.
- An uncommitted note or an unavailable author history no longer causes an otherwise successful sync to report failure.

## 0.1.31 - 2026-12-08

- **OldengClipper (Local Bridge + Chrome/Edge Extension)**:
  - Add `/clip/context` and `/clip/save` endpoints on the desktop loopback bridge (preferring port `27124` with zero-config extension-Origin authentication while blocking arbitrary web pages with `401`/`403`).
  - Ship a zero-dependency Manifest V3 Chrome/Edge extension **OldengClipper** (`clipper-extension/`, also packaged as `OldengClipper-<version>.zip` in GitHub Releases) with real-time Vault folder tree search, CORS-free background image localization into content-addressed `assets/tc-sha256-*`, universal "also insert link into any Kanban board or note section" picker, and 22 built-in site adapters (WeChat, Zhihu Column/Answer, CSDN, Cnblogs, Juejin, SegmentFault, OSChina, Geekbang/InfoQ, Aliyun/Tencent Cloud, Bilibili Video/Column with embedded `iframe`, YouTube with embedded `iframe` & clickable chapter checklist, Xiaoheihe, Xiaohongshu, Sspai, Douban, GitHub, Stack Overflow, Medium/Substack, Dev.to/Hashnode, and generic WordPress/Hexo/Hugo/VitePress/MDX blogs) supporting 8 math LaTeX rendering engines and original `published_at` extraction.
- **Lossless Author Tracking Across File Renames & Directory Reorganizations**:
  - Upgrade `GitRepository.fileAuthorsIndex()` to track pure content moves chronologically by Git blob OID without attributing the mover, and clear deleted paths so recreated files start fresh.
  - Resolve uncommitted moved files immediately via blob SHA-1 matching (excluding empty 0-byte files to prevent collisions on newly created untitled notes) and automatically migrate `.team/file-authors.json` entries on Obsidian rename events.
- **Admin Permission Hardening for Remote Reset Operations**:
  - Verify admin permission against companion `GET /api/whoami` before `initializeEmptyRemote` and `clearRemoteData`, and reorder `clearRemoteData` to delete the Git branch (hitting server `pre-receive` admin gates) before clearing S3 objects.
- **AI Collaboration Private Draft Workflow & Onboarding UX**:
  - Exempt `write_private_note`, `import_attachment(private)`, and `publish_private_note` from the public 60s burst circuit breaker and large-shrink guard while keeping full guardrails on public mutations.
  - Move the `团队密码` (`gitPassword`) field back to the top **个人身份与快速配置** section right beneath `个人 username`, so first-time members can pull encrypted remote config without opening Advanced Settings.

## 0.1.30 - 2026-12-08

- **Outline Mindmap Writing View**: Add a lossless, bidirectional Markdown Outline Mindmap view for writing structured notes and illustrated tutorials, mounted via the top-right view action button, file menu, and Command Palette (`Ctrl+E` quick switch back to Markdown).
  - **Single-Source Inline Native Editor**: Embed Obsidian's native CM6 Live Preview editor (`Line 1 = Title`, `Lines 2+ = Body`) with `Ctrl+V` cursor-position image paste (auto-deriving visual image child cards) and unified typography tokens across all embedded editors (`src/ui/native-editor.ts`).
  - **XMind-Style Keyboard Flow & Direct IME Typing**: Full mouse-free navigation (`Enter` sibling, `Tab` child, `Shift+Enter` body, `Space` edit/lightbox, `/` visual-anchor-locked collapse, `Alt+Arrows` reorder/indent/outdent), hidden IME sink so typing any letter (including CJK IME first keystroke) enters edit mode immediately, context-aware frosted glass HUD ("move list"), and high-DPI standalone SVG export.
- **QQ Bot Feature Feedback & Admin Kanban Routing**: Recognize `kind: "feedback"` / `qq-feedback` items from the `/反馈` bot command, format them with clear sender badges (`【反馈 · sender】` in Kanban, `> [!tip] 反馈` in normal notes), and add an optional `反馈插入位置（管理员）` (`inboxFeedbackSection`) setting to route member feedback into a dedicated Kanban column.
- **Knowledge Base Mindmap & Kanban Polish**: Add keyboard navigation (`Arrows`, `Space`, `Enter`, `0`) to Knowledge Base Mindmap; protect open Kanban card editor modals against external sync overwrites (`activeCardModals` + `pendingExternalData`); fix Kanban checkbox centering under large `baseFontSize`.
- **Settings, Team Dashboard & Author Attribution**: Split encrypted remote config into top-level pull-only quick setup and collapsible admin push (`高级设置 -> 团队公共管理`); upgrade `灵感目标笔记` to a fuzzy-searchable private-note suggest input; make the Team Dashboard contribution heatmap fluid to eliminate horizontal scrolling; exclude `assets/`, `AGENTS.md`, and `CLAUDE.md` from Team Dashboard recent updates and author counts; tighten `SharedPluginsModal` spacing and scrolling.

## 0.1.29 - 2026-12-07

- **P0 Fix (`lazyAttachments` cache safety & startup reconciliation)**: Deleting or clearing local cached `assets/` files in on-demand attachment mode no longer records remote deletions, triggers false bulk-deletion confirmation dialogs, or modifies `.team/assets-manifest.json`; startup reconciliation now skips absent remote attachments when `lazyAttachments` is enabled.
- **Faster & More Resilient Attachment Downloads**: Upgrade remote attachment downloads (`<= 8 MiB`) to 4x concurrency while keeping `> 8 MiB` chunked downloads sequential; automatically retry transient S3 transport errors (`net::ERR_CONNECTION_CLOSED`, `net::ERR_CONNECTION_RESET`, `socket hang up`, etc.) for idempotent `GET`/`HEAD` requests and treat all Chromium `net::ERR_*` errors as retryable.
- **Native Markdown Kanban View**: Add a lossless, zero-dependency Markdown Kanban view (`Board` / `List` / `Table` modes) with native Obsidian Live Preview card editing (`Ctrl+N` quick add, Easy Typing & `[[` suggest support), draggable lane widths, per-file preferred view persistence, universal "Open as Kanban" conversion preserving existing prose, and multi-note task/char progress tracking under cards.
- **Native Knowledge Base Mindmap**: Add a 60fps SVG pan-and-zoom Knowledge Base Mindmap view with live search, subfolder focus, `私人笔记/` toggle, and automatic refresh on vault changes.
- **One-Step `[[` Note Creation & Folder Expansion**: Pressing `[[` for a non-existent title offers direct `新建并引用` creation (preserving native suggest whenever matches exist), and pressing `Tab` a second time on a folder link expands it into `[[Folder/|]]`.
- **Configurable Inbox Target**: Allow choosing any private note under `私人笔记/` and auto-scanning Kanban columns or Markdown headings as the inbox pull destination.
- **Redesigned Local Changes, Commit History & Unified Git Diff Modal**: In-place refreshes without flicker, responsive desktop (`70%` width) and mobile layouts, and a GitHub-style unified Diff modal (`HEAD` vs worktree) with dual line numbers and changed-only / full-file toggle.
- **Reorganized Settings & Destructive Action Highlighting**: Move Quick Config & Identity to the top, collapse team-synced/infrastructure/dangerous controls under an expandable Advanced Settings section, and highlight repository-reset/wipe buttons in red.

## 0.1.28 - 2026-12-06

- Streamline the Command Palette from 19 flat entries down to 7 daily commands plus a fuzzy-searchable `更多工具与高级操作…` submenu modal, while exposing every plugin action as a dedicated control in the Settings tab.
- Improve large-vault and mobile sync performance: prune `assets/` during `statusMatrix` scans when no legacy asset is tracked, upload attachments with 4x concurrency, and enable on-demand attachment downloads (`lazyAttachments`) by default plus a `下载全部远端附件` command.
- Improve author attribution: automatically mark untouched initial bulk-import notes as `待认领`, and make the inline title author decoration hover-clickable to open a quick author editor modal without changing note typography.
- Add end-to-end encrypted remote team configuration sync (`PBKDF2-SHA256` + `AES-256-GCM`) under Quick Import / Export so members can pull team settings via HTTPS + team passphrase without copying long `tc1.` strings.
- Add AI collaboration infrastructure and four-layer safety guardrails:
  - Desktop-only local loopback MCP server (`127.0.0.1`, enabled by default) with 18 tools covering public/private note read/write, full-text search, folder listing, link-safe move/trash, author management, guarded sync, and content-addressed `import_attachment` with real-time image link validation, anti-truncation guard, and 60s burst circuit breaker.
  - Sync team public AI rules via `.team/agents-rules.md` (editable in Settings) into local-only `AGENTS.md` (hidden in Obsidian file explorer, git-ignored, preserving personal sections) and auto-maintain `.mcp.json` + zero-dependency `mcp-stdio.mjs`.
  - Automatically install local `.git/hooks/{pre-commit, pre-push, reference-transaction}` CLI write-guard hooks with actionable Agent guidance, plus a Pre-Sync Gate blocking corrupted `.team/*.json`, cross-zone private links, leaked credentials, raw images, junk files, and oversized binaries.
- Add minimal remote inbox pulling into `私人笔记/灵感收件箱.md` on startup, every 5 minutes, on window focus (15s debounce), on sync, and via command palette.

## 0.1.27 - 2026-09-08

- Rework public synchronization into a durable pull-first transaction: safely fetch and integrate remote changes, replay local staged work with three-way merging, then request destructive/configuration confirmation and push. Identical remote changes no longer create duplicate commits; real conflicts continue in the conflict editor.
- Make full attachment imports resilient to temporary object-store failures, add bounded retry and access-denial diagnostics, and fix ranged S3 downloads in environments that normalize `Range` headers.
- Avoid a redundant attachment synchronization cycle when Obsidian emits a delayed event for a just-downloaded remote attachment.
- Keep the mobile synchronization-progress modal open after tapping the status bar.
- Generate `Update vault: N files` from the final Git index, and attribute document authors through merges precisely: inherited parent content is not assigned to the merger, while a genuine manual conflict-resolution result is.
- Add detailed, redacted timing diagnostics for Git fetch, remote diff assessment, merge, and attachment materialization.

## 0.1.21 - 2026-08-30

- Add a protected Git author display-name manager with case-insensitive local mappings, consistent author rendering across titles/history/statistics/status, and configuration-string import/export support. Mappings do not rewrite Git history or server accounts.
- Rename the provider-specific S3 settings section to the provider-neutral `S3 对象存储`.

## 0.1.20 - 2026-08-30

- Show a completion modal after any successful synchronization when shared plugin files or enablement changed, reminding users to restart Obsidian. Desktop users can restart Obsidian directly from the modal.

## 0.1.19 - 2026-08-30

- Raise the minimum Obsidian version to 1.12.3 and download attachments larger than 8 MiB in 8 MiB ranged chunks with incremental SHA-256 verification and atomic temporary-file replacement, removing the temporary mobile 32 MB download restriction.

## 0.1.18 - 2026-08-30

- Guard the mobile large-attachment crash path: remote objects over 32 MB are deferred before `requestUrl()` allocation, while normal attachments retain full SHA-256 verification and detailed transfer-stage logging.

## 0.1.17 - 2026-08-30

- Export diagnostic logs as a JSON file in the local-only `私人笔记/` folder instead of requiring the full report to fit in the clipboard.

## 0.1.16 - 2026-08-30

- Add persistent, redacted diagnostic logging with attachment read/upload/download timing, uncaught-error capture, and a mobile-friendly export window.

## 0.1.15 - 2026-08-30

- Include the mobile synchronization progress modal in the published plugin build.

## 0.1.14 - 2026-08-30

- Show a mobile-friendly synchronization progress modal with phase, `current/total`, current item, and a progress bar when the mobile status bar is unavailable.

## 0.1.13 - 2026-08-30

- Fix mobile vault import failing with `Buffer is not defined` by bundling and injecting the browser-compatible Buffer implementation required by `isomorphic-git`.

## 0.1.12 - 2026-08-30

- Centralize file-author resolution in `FileAuthorService`, including manual assignments, complete Git-history fallback, caching, batch progress, and document-level counting.
- Make the history page's author distribution use the same source and precedence rules as note-title author metadata.
- Add full-year contribution-wall history through a time-bounded Git log query instead of the history table's 200-commit display limit.
- Keep the contribution wall in place while its complete-year history loads and avoid hover geometry changes that create horizontal overflow.
- Reuse an existing hidden `.team` directory when saving the file-author registry and immediately mark the registry as a managed local change.
