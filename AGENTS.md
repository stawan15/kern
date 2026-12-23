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
- **No design slop / no special glyphs:** plain ASCII prompt/status marks
  (`> `, `ok`, `failed`, `-`, `*`, box drawing only for structural lines when
  essential). No decorative emoji, gradients, glow, animations or dashboard
  chrome. The transcript is normal terminal scrollback and must reflow on
  resize/tiling.
- **Privacy:** no telemetry, update checks or hidden network calls. The only
  outbound requests are to the user-configured model provider. API keys come
  from env vars and are never written to disk or logs. Sessions are written
  0600 and keys are redacted.
- **Safety:** file tools stay inside the workspace; plan mode is read-only;
  tool outputs are capped. Never weaken these without tests.
- **Tests:** unit tests for parsing, providers (mock HTTP/SSE), tools, path
  boundaries, plan mode, sessions and CLI integration. Keep tests fast and
  deterministic; never hit real provider APIs in tests.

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
