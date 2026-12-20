# Contributing

## Development setup

Use Node.js 20 or later.

```bash
npm install
npm run check
npm run docs:check
```

Use `npm run dev` for a development bundle with an inline source map. Install the generated `dist/main.js`, `dist/manifest.json`, and `dist/styles.css` in a test Vault.

## Sync regression tests

Install Git with `git http-backend` available on `PATH`. The tests create disposable Vaults, a bare repository and loopback servers. They need no personal Vault, remote account or phone.

- `npm test` includes the 300-file recovery scenario, selected process kills and four 32-step chaos plans. Each fixed plan runs three times and must produce the same logical observations.
- Before a sync release, also run `npm run test:nightly`. It expands the crash points, exercises 500 mixed changes and 562 deletions (about 55 MB), and runs 32 plans of 40 steps each.
- To replay a failure, save the JSON following `TC_SYNC_TRACE=` to a file outside the repository. Pass its contents as `TC_SYNC_TRACE` to `npx vitest run tests/sync-chaos.test.ts`. Unset the variable before running the full suite: trace mode replaces generated cases. To repeat a fixed seed instead, use the exact test name shown by Vitest with `-t` and the original mode.
- To shrink a failing trace, set `TC_SYNC_SHRINK=1` alongside `TC_SYNC_TRACE` and run `npx vitest run tests/sync-chaos.test.ts --reporter=verbose --silent=false` so the reporter prints the result. The reducer removes chunks and then single steps, retaining only runs that hit the original failure. Replay the JSON after `TC_SYNC_MIN=` with shrinking disabled. Keep each action's `step` intact: it determines the original timestamp and payload.
- Each v2 plan starts with both transports available. It exercises the same paths across devices and generations, then interleaves an incident with other actions. After two joint rounds, verify both disks and indexes. The third round must leave the Git tip, DAV index and publication counts unchanged.

Use `tests/sync-lab` to inject faults at I/O boundaries and verify the actual disk or remote bytes. Use an IPC cut for process death; a rejected promise exercises normal error handling and rollback instead.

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
