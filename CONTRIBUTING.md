# Contributing

## Development setup

Use Node.js 20 or later.

```bash
npm install
npm run check
npm run docs:check
```

Use `npm run dev` for a development bundle with an inline source map. Install the generated `dist/main.js`, `dist/manifest.json`, and `dist/styles.css` in a test Vault.

## Pull requests

- Keep changes focused and cross-platform. Runtime code must not depend on Node.js, Electron, or a system Git executable.
- Add or update tests for behavior changes.
- Do not commit credentials, exported Oldeng Team Core configuration strings, Vault data, or generated `dist/` files.
- Run `npm run check` and `npm run docs:check` before opening a pull request.
- Update affected guides, screenshots, both READMEs and the `Unreleased` section of `CHANGELOG.md` alongside user-visible changes. In the PR, link the affected pages or briefly explain why no docs changed.

## Documentation checks

`npm run docs:check` builds VitePress and checks the generated guide, including local links, anchors, images, route map and local search. It also checks local file links in both READMEs and the other root guides, version metadata and release entries. The sidebar in `docs/.vitepress/config.mts` defines the public pages. Add new guides there. Keep internal design notes and regression reports in `.local-docs/` outside the site. A failed check stops CI and release packaging.

For changed instructions, compare the affected steps with the current interface: check the button label, defaults, expected result and any recovery steps. A passing build cannot tell whether the advice is correct. For example, undoing one deletion and resetting a whole vault both use valid commands, but have different effects.

## Releases

Release tags must exactly match the semantic version in `manifest.json`, `package.json`, and `versions.json`. Do not prefix tags with `v`.

When bumping the version, move the unreleased changes into the first numbered `## X.Y.Z - YYYY-MM-DD` entry of `CHANGELOG.md`, add a user-facing `## X.Y.Z（YYYY-MM-DD）` entry to `docs/changelog.md`, and write `.github/release-notes/X.Y.Z.md` starting with `# Oldeng Team Core X.Y.Z`. Include a summary under each heading. Run `npm run docs:check` locally; the release workflow also checks the tag against the built plugin before publishing.

### Small fix release path

Use this path for a focused, low-risk bug fix with a clear reproduction or diagnostic result:

1. Inspect only the affected module and its direct tests, then make the focused implementation and regression test.
2. Update the version, both changelogs and release notes as above.
3. Run one final `npm run docs:check`, `npm run check` and `npm run verify-release -- <version>` after the final edit.
4. Commit, push, create the exact version tag, and use `gh run watch` or `gh run view` to confirm CI and Release.

Do not add review agents, browser automation, or a second complete local gate by default. Escalate only for a failed gate, destructive behavior, a security boundary, a cross-module contract, or a material desktop/mobile uncertainty. Once the final local gate passes, do not edit code again; return to step 3 if any edit is required. If no command output or concrete analysis result is produced for 60 seconds, report the status instead of continuing open-ended investigation. The target is completion, including release confirmation, within 15 minutes.
