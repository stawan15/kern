# Kern agent guide

Kern is a small, clean terminal coding harness. Keep it small, readable and
honest. This repository follows the workflow:

**plan → process → MR → review → approve → merge**

## Rules
- **Stack:** Bun + TypeScript strict ESM. Zero runtime dependencies; dev
  dependencies only (`typescript`, `@types/bun`). Do not add a runtime package
  without a clear reason and an ADR/plan note.
- **Commits:** small, focused commits with imperative subjects.
- **MR workflow:** never push directly to `main` on GitLab; work on a branch,
  open an MR, get review/approval, then merge. GitHub is a CI mirror.
- **Checks:** `bun run typecheck`, `bun test`, `bun run build` must pass.
  `gofmt`-style formatting is handled by the project's existing conventions;
  keep TypeScript formatted consistently with the surrounding code.
- **Design:** interactive TTYs use a full-screen alt-screen TUI
  (`src/terminal/tui.ts`). The default `pink-night` and `sky-day` sakura themes
  render a responsive pixel-cat/KERN HARNESS hero, rounded input box, context
  progress bar, and side-by-side edit/write diffs; default theme selection `auto`
  follows system dark/light (`pink-night` or `sky-day`), while `minimal` keeps the compact
  `>_` mark, thin hairline rules and sage/slate palette. Include a functional
  ASCII spinner while busy, truecolor palette with 16-color fallback, and
  redraw/reflow on resize/tiling. No decorative emoji, glow or third-party
  dashboard chrome. Headless `-p`, piped/non-TTY runs and `--no-tui`, plus
  `TERM=dumb`/legacy consoles, keep the plain ASCII scrollback UI (`> `, `ok`,
  `failed`, `-`, `*`).
- **Privacy:** no telemetry or hidden network calls. Outbound requests are the
  user-configured model provider, the opt-out OpenCode Go quota lookup
  (`--no-usage`/`KERN_USAGE=0`), explicit model-list requests (Fetch models,
  `/model`, `--doctor`), the explicit opt-in local Second Brain API
  (`--brain`/`KERN_BRAIN=1`; loopback only unless `KERN_BRAIN_ALLOW_REMOTE=1`;
  PIN never logged or written), and updates only via explicit `--update` /
  `/update` or opt-in `--auto-update` (default off, saved in config; GitHub
  releases with SHA-256 verification). API keys come from
  environment variables, session-only menu entry, or the opt-in OS keychain
  (`--keychain`); they are never written to Kern config, session/export files,
  or logs. Sessions and exports are written 0600 and keys are redacted. Bash
  strips provider credential env vars and configured secret values by default
  (`KERN_BASH_PASS_SECRETS=1` opts out).
- **Safety:** file tools stay inside the workspace; plan mode is read-only;
  tool outputs are capped. Never weaken these without tests.
- **Tests:** unit tests for parsing, providers (mock HTTP/SSE, retries,
  timeouts), tools, path boundaries, plan mode, sessions, CLI integration,
  display width/wrapping, TUI frame rendering and key/input state. Keep tests
  fast and deterministic; never hit real provider APIs in tests.

## Subagent roles
Defined in `.opencode/agents/`:
- `planner` — plan only (writes `docs/plan.md` when asked).
- `implementer` — executes the plan with tests.
- `reviewer` — read-only review of correctness, security and tests.
- `qa` — read-only verification and reproducible test/typecheck/build reports.
- `release` — release checklist/artifacts when a release is requested.

Use the roles in order: planner → implementer → (open MR) → reviewer → fix →
qa → approve → merge. Subagent reports should cite files and line numbers and
state a clear verdict (`APPROVE` / `REQUEST CHANGES`).
