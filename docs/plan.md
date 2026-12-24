# Kern v0.1 — Plan

## What we are building
**Kern** is a small, clean coding harness for the terminal. It takes a plain
problem statement, streams an answer, and uses four tools to read, write, edit
and run code in the current project. The feel is Pi-like minimalism with a clean full-screen terminal UI on
interactive TTYs (inspired by Antigravity CLI) and a plain ASCII scrollback
fallback for pipes/`--no-tui`/`-p`: no decorative emoji, no gradients, no
telemetry.

## North star
- **Quiet shell, useful work.** The full-screen TUI keeps branding, transcript,
  input and status in one calm frame; the scrollback fallback keeps `> `, tool
  activity and assistant text in normal terminal history.
- **Small and honest.** A minimal system prompt, four tools, one visible agent
  loop, explicit errors, and no hidden upgrades, analytics or background
  network calls.
- **Responsive by construction.** The TUI redraws its layout on resize/tiling;
  the scrollback fallback naturally reflows in normal terminal history and is
  used for non-TTY, `TERM=dumb`, legacy consoles and `--no-tui`.
- **Copy-first.** User text, answers, code and tool output are plain and
  selectable; ANSI styling never becomes part of copied content, and the
  scrollback fallback stays plain ASCII.

## Tech stack (chosen)
**Bun 1.4 + TypeScript (strict, ESM) + zero runtime dependencies.**

Why this is the best fit:
- **Pi-adjacent ecosystem:** provider APIs, streaming SSE/JSON and agent loops
  are first-class in TypeScript; weak/absent external SDKs are not needed.
- **Single-file binaries:** `bun build --compile` produces standalone binaries
  for macOS/Linux/Windows without a runtime installed; startup and build are
  fast for an interactive CLI.
- **Tiny supply chain:** zero runtime dependencies (only `typescript` and
  `@types/bun` as dev dependencies); Node built-ins cover readline, fs,
  process spawning, HTTP and crypto.
- **Fast feedback:** `bun test`, strict `tsc --noEmit` and a native Bun build
  keep the loop instantaneous; tests can use Bun's built-in HTTP server for
  deterministic mock provider streams.
- **Clean TUI without a framework:** an in-house alt-screen renderer over raw
  terminal input (frame layout, ANSI-aware wrapping, key parser, history,
  paste, resize) plus the plain scrollback fallback, with zero UI runtime
  dependencies.

## Architecture
```
src/cli.ts                 CLI flags, startup, TUI/REPL/headless dispatch
src/args.ts                tiny strict flag parser + help/version
src/config.ts              env/flag provider+model+session resolution
src/types.ts               Message, Provider, ChatRequest, StreamEvent types
src/version.ts             version constant
src/providers/
  errors.ts                ProviderError / ConfigError
  http.ts                  fetch timeout, transient retry/backoff helper
  openai.ts                OpenAI-compatible streaming chat completions
  anthropic.ts             Anthropic Messages streaming
  index.ts                 provider presets, key env, auto-detection
src/agent/
  prompt.ts                minimal system prompt + project AGENTS.md
  loop.ts                  agent turn loop, tool execution, events
src/tools/
  types.ts                 Tool interfaces + argument validation helpers
  index.ts                 read / write / edit / bash registry + JSON schemas
  read.ts                  workspace-confined file read (offset/limit)
  write.ts                 workspace-confined file write
  edit.ts                  exact unique string replace (+ replace_all)
  bash.ts                  shell command with timeout/output cap
src/session.ts             JSONL transcript persistence (0600) + --continue
src/terminal/
  ansi.ts                  display width, ANSI-aware wrapping, truncation
  table.ts                 GFM table parsing and box/card table renderer
  style.ts                 ANSI/truecolor styling, NO_COLOR aware
  transcript.ts            line-based clean markdown/answer renderer
  repl.ts                  readline scrollback REPL (non-TTY / --no-tui)
  tui.ts                   full-screen TUI model, frame renderer, raw input
  headless.ts              -p mode: final answer on stdout, tools on stderr
src/util/
  sse.ts                   SSE line parser
  paths.ts                 workspace boundary checks
  format.ts                UTF-8-safe truncation, terminal sanitizing, formatting
assets/
  logo.svg / logo.png      horizontal brand lockup
  logo-mark.svg / .png     square terminal mark
  logo.txt                 plain-text ASCII mark
```
Data flow:
`CLI -> config -> Provider stream -> Agent loop -> tool registry -> events -> transcript renderer -> terminal`
with every message also appended to an optional JSONL session.

## Providers (v0.1)
Preset profiles (all overridable via `--provider`, `--model`, `--base-url`):
- **openai** — `OPENAI_API_KEY`, `https://api.openai.com/v1` (OpenAI-compatible)
- **anthropic** — `ANTHROPIC_API_KEY`, native Messages API
- **opencode-go** — `OPENCODE_API_KEY` (or `OPENCODE_GO_API_KEY`),
  `https://opencode.ai/inference/go/openai/v1` (OpenAI-compatible; sends
  `x-opencode-session` and a `kern/<version>` User-Agent; default model
  `deepseek-v4.1-flash`)
- **openrouter** — `OPENROUTER_API_KEY`
- **groq** — `GROQ_API_KEY`
- **deepseek** — `DEEPSEEK_API_KEY`
- **xai** — `XAI_API_KEY`
- **mistral** — `MISTRAL_API_KEY`
- **gemini** — `GEMINI_API_KEY` via Google's OpenAI-compatible endpoint
- **ollama** — local `http://localhost:11434/v1` (keyless)
- **lmstudio** — local `http://localhost:1234/v1` (keyless)
- **custom** — `--base-url` + `KERN_API_KEY` (OpenAI-compatible)

Auto-detect picks the first configured provider key when `--provider` is
omitted; `KERN_MODEL` or `--model` overrides the default model.
Only provider API calls leave the machine — no telemetry, update checks or
background requests.

## Modes and tools
Only two modes, matching the user's preference.
- **auto** (default): tools run directly inside the workspace.
- **plan**: read-only; `write`, `edit` and `bash` are refused with a clear
  message; `read` still works.

Tools (exactly four):
1. **read** — read a workspace file with optional line `offset`/`limit`;
   bounded output; returns numbered lines.
2. **write** — write a workspace file (creates parent dirs); shows line count.
3. **edit** — exact-string replacement; fails if old text is missing or
   ambiguous; `replace_all` optional; reports `+added -removed`.
4. **bash** — run a shell command in the workspace; configurable timeout
   (default 30s); output capped (lines/bytes); returns exit code and output.

Workspace boundary: file tools resolve paths against the workspace and reject
paths outside it; bash runs with `cwd = workspace`. No credential files are
read implicitly; secrets are never stored in config or sessions.

## CLI / TUI
- Interactive TTY: full-screen alt-screen TUI (`src/terminal/tui.ts`,
  Antigravity CLI-inspired):
  - header: 5-row block `>_` mark beside brand/version, tagline, model and
    mode/cwd (`assets/logo.svg` / `logo-mark.svg` are the matching assets)
  - welcome notice card with vertical accent bar and `esc to dismiss`, or a
    resumed-session notice; transcript viewport with markdown answers, user
    `>` lines, tool lines and receipts; PgUp/PgDn or mouse wheel scroll;
    GFM tables render as aligned box-drawing tables with wrapped cells, or
    stacked label/value cards when the terminal is too narrow
  - full-width input box with thin rules, accent `>` prompt, placeholder,
    and a footer with key hints on the left and `mode · model` on the right
  - raw input editing (arrows/Home/End/Delete/Backspace, Ctrl-U/K/W, history
    Up/Down, bracketed paste); Ctrl-C interrupts a busy turn or asks twice at
    an empty prompt to exit; Ctrl-D exits on empty input; ASCII spinner while
    busy; redraws on resize/tiling
  - palette: truecolor dark palette (Google-style blue/green/yellow/red/grey,
    inspired by Antigravity CLI) with 16-color fallback and `NO_COLOR` support
- Plain scrollback REPL fallback for pipes/TTY with `--no-tui`:
  - startup: compact multi-line ASCII header with `>_` mark, version,
    tagline, model, mode and cwd, plus a key-hint line
  - prompt: `> ` with readline editing/history; `\` continuation;
    `/exit`, `/quit`, `/clear`, `/help` local commands
  - assistant text streamed through a line renderer: sentence-case bold
    headings, clean paragraphs, `-` bullets, colored inline code, code blocks;
    tool activity and turn receipt lines; `NO_COLOR` respected
- Non-interactive: `kern -p "prompt"` prints the final answer to stdout
  (tool activity to stderr), suitable for piping/scripts.
- `/help` in scrollback and `--help` use plain ASCII text.

## Sessions
- JSONL per session in `~/.config/kern/sessions/<id>.jsonl` (or
  `$KERN_CONFIG_DIR/sessions`), directories/files created 0700/0600.
- Default: new session each run; `--continue` resumes the latest session for
  the current workspace; `--session <id>` resumes a specific one.
- Persisted messages are the canonical conversation messages (user, assistant
  with tool calls, tool results); on resume, tool results are replayed as
  context.

## Safety and privacy
- No telemetry, no update checks, no hidden network calls.
- API keys come from environment variables (or `KERN_API_KEY` for custom);
  never written to disk, never logged. Session writer redacts configured key
  values before writing.
- File tools reject paths escaping the workspace; plan mode is read-only.
- Shell tool output and file reads are capped to avoid flooding context.
- Bash child env strips provider credential variables and configured secret
  values by default; `KERN_BASH_PASS_SECRETS=1` is an explicit opt-in.
- Provider HTTP calls have a per-attempt timeout and bounded exponential
  retries for transient network/status failures before streaming begins.

## Non-goals for v0.1
No MCP, extensions, skills, images, subagents inside the harness, multiple
session tabs, configurable themes, permission prompt UI, general mouse
interaction beyond wheel scrolling, streaming markdown AST, web UI, package
manager installers, or releases. Keep the core understandable in one sitting.

## Workflow and subagent roles
Repository workflow: **plan → process → MR → review → approve → merge**.
Role definitions live in `.opencode/agents/`:
- `planner` — turns a request into a concise implementation plan (docs only).
- `implementer` — executes the plan in small, tested changes.
- `reviewer` — read-only correctness/security/test review with findings and a
  verdict.
- `qa` — runs typecheck/tests/build and reports reproducible failures.
- `release` — release checklist and artifact verification when requested.

## Task checklist
### Phase 0 — Repo & plan
- [x] Create repository, plan (`docs/plan.md`), role files and repo guidance.
### Phase 1 — Foundation
- [x] `package.json`, `tsconfig.json`, `.gitignore`, MIT license, README.
- [x] CLI flag parsing/help/version; config resolution from flags/env.
- [x] SSE parser helper + terminal style/transcript primitives.
### Phase 2 — Providers
- [x] OpenAI-compatible streaming client + presets/auto-detect.
- [x] Anthropic Messages streaming client.
- [x] Mock-server tests for text, tool calls and errors.
### Phase 3 — Tools & agent loop
- [x] read/write/edit/bash with workspace boundary, plan mode and caps.
- [x] minimal prompt + AGENTS.md loading.
- [x] agent loop with streaming events, tool iteration, errors, usage/duration.
- [x] tests for every tool, path escape, plan mode, mock agent turns.
### Phase 4 — UI & sessions
- [x] transcripts renderer (clean CLI markdown, NO_COLOR).
- [x] readline REPL with history, `/help`, `/clear`, `/exit`, continuation.
- [x] headless `-p` output; JSONL sessions + `--continue`/`--session`.
- [x] CLI integration test against a local mock provider server.
- [x] full-screen alt-screen TUI (header, welcome, transcript viewport, input
  box, footer, spinner), `--no-tui` plain scrollback fallback.
- [x] provider timeouts/retries with backoff; bash child env secret stripping;
  mouse wheel transcript scroll + scroll indicator; bounded malformed-markup
  parsing.
### Phase 5 — Verification & docs
- [x] README usage/env/tools/modes/sessions/privacy; `docs/plan.md` updated.
- [x] `bun run typecheck`, `bun test`, `bun run build`; binary smoke test.
- [x] GitHub Actions CI workflow (linux/macos/windows) and GitLab MR review flow.

## Acceptance criteria
1. A new user can run `bun run src/cli.ts --help` and `kern -p "..."` against a
   configured or mock OpenAI-compatible/Anthropic provider, with streaming in
   the interactive REPL.
2. The agent performs multi-step tool loops (`read` → `edit`/`write` →
   `bash`), reports clear errors, and is read-only in `plan` mode.
3. File tools cannot touch paths outside the workspace; secrets are never
   persisted; no network request happens except the chosen provider.
4. The interactive TUI is readable at 40–200 columns with Thai/emoji/SARA AM,
   reflows on resize/tiling and respects `NO_COLOR`; headless/`--no-tui`
   scrollback output stays plain ASCII and copy-friendly.
5. Sessions save/resume with `--continue`/`--session` and are 0600.
6. `bun run typecheck`, `bun test`, `bun run build` all pass; no runtime
   dependencies; CI workflow is ready.
