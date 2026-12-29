# Contributing to Kern

Kern is a small, clean coding harness for the terminal. Contributions are
welcome when they keep it small, readable and honest.

## Ground rules

- **Stack:** Bun + TypeScript strict ESM. Zero runtime dependencies; dev
  dependencies are limited to `typescript` and `@types/bun`. Do not add a
  runtime package without a clear reason and a plan note.
- **Privacy:** no telemetry or hidden network calls. Outbound requests are
  limited to the configured model provider, the opt-out OpenCode Go quota
  lookup, explicit model-list requests, explicit or opt-in GitHub release
  updates (`stawan15/kern` releases only, SHA-256 verified), and the opt-in
  Second Brain API (`--brain`; loopback by default, HTTPS required for remote
  with `KERN_BRAIN_ALLOW_REMOTE=1`).
- **Secrets:** API keys come from environment variables, session-only menu
  entry, or the opt-in OS keychain (`--keychain`), and are never written to
  Kern config, session/export files, or logs. Session and export files are
  written `0600` with secret redaction; `--keychain` persists menu-entered keys
  only in the OS keychain.
- **Safety:** file tools and exports stay inside the workspace (including
  symlink checks); plan mode is read-only; tool outputs are capped; sensitive
  credential paths are blocked unless explicitly allowed. Do not weaken these
  without tests.
- **TUI:** full-screen alt-screen terminal UI with sakura `pink-night` and
  `sky-day` themes (responsive pixel-cat/KERN HARNESS hero, rounded input box,
  context bar, side-by-side edit/write diffs) plus the original `minimal`
  theme; default theme selection `auto` follows system dark/light; functional ASCII spinner, truecolor palette with 16-color fallback,
  and resize/tiling redraws. Headless, piped, `--no-tui` and `TERM=dumb` runs
  keep the plain ASCII scrollback UI. No decorative emoji, glow or third-party
  dashboard chrome.
- **Website:** `site/` is self-contained with no build step, no external fonts
  or third-party runtime requests, and must stay accessible and responsive.

## Workflow

Kern follows **plan -> process -> MR -> review -> approve -> merge**.

1. Create a focused branch from `main`.
2. Keep commits small with imperative subjects.
3. Add or update tests for behavior changes.
4. Run all checks before opening an MR:

   ```sh
   bun run typecheck
   bun test
   bun run build
   ```

5. Open a merge request (GitLab is primary; GitHub is a CI mirror) describing
   the change, tests run and any tradeoffs. Include screenshots for visible TUI
   or site changes when useful.
6. Address reviewer and QA findings, get approval, then merge. Do not push
   directly to `main`.

Tests must stay fast, deterministic and offline: use temporary workspaces and
local mock HTTP/SSE servers; never call real provider APIs.

## Reporting security issues

Please do not open public issues for vulnerabilities. See
[SECURITY.md](SECURITY.md) for the private reporting channel and scope.
