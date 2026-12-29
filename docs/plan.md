# Kern — Plan

## What we are building
**Kern** is a small, clean coding harness for the terminal. It takes a plain
problem statement, streams an answer, and uses six core tools to read, write,
edit, run code and search (`grep`/`glob`), plus an interactive `question` tool
in the TUI to clarify requirements with the user, in the current project. The
feel is Pi-like minimalism with a clean minimal-editor full-screen terminal UI
on interactive TTYs and a plain ASCII scrollback fallback for
pipes/`--no-tui`/`-p`: no decorative emoji, no gradients, no telemetry.

## North star
- **Quiet shell, useful work.** The full-screen TUI keeps branding, transcript,
  input and status in one calm frame; the scrollback fallback keeps `> `, tool
  activity and assistant text in normal terminal history.
- **Small and honest.** A minimal system prompt, six core tools plus TUI
  `question`, one visible agent loop, explicit errors, no hidden upgrades,
  analytics or background network calls (updates are opt-in or explicit).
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
  http.ts                  header/chunk timeouts, transient retry/backoff, onRetry
  openai.ts                OpenAI-compatible streaming chat completions (effort)
  anthropic.ts             Anthropic Messages streaming (effort)
  index.ts                 provider presets, custom providers.json, key env, auto-detect
src/agent/
  prompt.ts                minimal system prompt + AGENTS.md
  loop.ts                  agent turn loop, tool execution, events, changes
src/usage.ts               OpenCode Go quota fetch/parse + compact/detail format
src/models.ts              explicit provider model-list fetch, metadata, caps, cache
src/context.ts             token/context estimate, formatting, auto-compact threshold
src/export.ts              workspace-confined redacted Markdown transcript export
src/preferences.ts         non-secret config.json model overrides (0600 atomic)
src/doctor.ts              --doctor diagnostics (config, provider, model list, sandbox, redaction)
src/session-keys.ts        in-memory session-only provider keys from TUI menu
src/keychain.ts            opt-in OS keychain backends (security/secret-tool/Credential Manager)
src/omarchy.ts            Omarchy session detection, ~/.agents/AGENTS.md loader + shared skill names
src/tools/
  types.ts                 Tool interfaces + shared argument coercion helpers
  validate.ts              JSON-schema argument validation before execution
  index.ts                 read/write/edit/bash/grep/glob/question/brain_search registry + schemas
  read.ts                  workspace-confined file read / directory listing (offset/limit)
  write.ts                 workspace-confined file write
  edit.ts                  exact unique string replace (+ replace_all)
  diff.ts                  compact side-by-side line diff metadata for edit/write
  bash.ts                  shell command with timeout/output cap, workdir, optional sandbox
  grep.ts                  regex or literal content search with caps/filters
  glob.ts                  sorted workspace file matching with caps
  question.ts              structured user question tool + validation/formatting
  brain.ts                 read-only brain_search tool (opt-in, plan-allowed)
  search.ts                shared file-tree walker (ignored dirs, symlinks)
  sandbox.ts               opt-in sandbox-exec (macOS) / bwrap (Linux) wrapper
src/session.ts             JSONL transcript persistence (0600) + --continue
src/update.ts              explicit/opt-in GitHub release self-update (SHA-256)
src/brain.ts               opt-in local Second Brain API client (PIN, cookie, caps)
site/                      static product/install landing page (no build step;
                           deployed to GitHub Pages by .github/workflows/pages.yml)
benchmarks/                local mock benchmark, SWE-bench and Harbor adapters
scripts/
  install.sh               one-command release installer (gh/curl + SHA-256 + Omarchy launcher)
  build-release.ts         cross-platform release artifacts + SHA256SUMS
  release-notes.ts         extracts CHANGELOG release notes
  omarchy-pkg.sh           generates Arch/Omarchy PKGBUILD + package metadata
src/terminal/
  ansi.ts                  display width, ANSI-aware wrapping, truncation
  table.ts                 GFM table parsing and box/card table renderer
  style.ts                 ANSI/truecolor minimal styling, NO_COLOR aware
  commands.ts              TUI slash-command registry and completion
  diff-view.ts             side-by-side/unified tool diff renderer
  transcript.ts            line-based clean markdown/answer renderer
  question-prompt.ts       TUI question panel state machine (single/multi/custom)
  repl.ts                  readline scrollback REPL (non-TTY / --no-tui)
  tui.ts                   full-screen TUI model, frame renderer, raw input
  provider-menu.ts         provider list + quick key connect + add-provider form + model picker
  session-menu.ts          session list/resume/rename/delete overlay
  usage-poller.ts          provider-aware OpenCode Go quota polling
  headless.ts              -p mode: final answer on stdout, tools on stderr
src/util/
  sse.ts                   SSE line parser
  paths.ts                 workspace boundary checks
  sensitive.ts             credential-like path detection and overrides
  effort.ts                low/medium/high/off effort parsing
  format.ts                UTF-8-safe truncation, terminal sanitizing, formatting
assets/
  logo.svg / logo.png      horizontal brand lockup
  logo-mark.svg / .png     square terminal mark
  logo.txt                 plain-text ASCII mark
```
Data flow:
`CLI -> config -> Provider stream -> Agent loop -> tool registry -> events -> transcript renderer -> terminal`
with every message also appended to an optional JSONL session.

## Providers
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
- **moonshot** — `MOONSHOT_API_KEY`, `https://api.moonshot.ai/v1`
- **zai** — `ZAI_API_KEY`, `https://api.z.ai/api/paas/v4`
- **minimax** — `MINIMAX_API_KEY`, `https://api.minimax.io/v1`
- **together** — `TOGETHER_API_KEY`, `https://api.together.xyz/v1`
- **fireworks** — `FIREWORKS_API_KEY`, `https://api.fireworks.ai/inference/v1`
- **cerebras** — `CEREBRAS_API_KEY`, `https://api.cerebras.ai/v1`
- **perplexity** — `PERPLEXITY_API_KEY`, `https://api.perplexity.ai`
- **dashscope** — `DASHSCOPE_API_KEY`, `https://dashscope-intl.aliyuncs.com/compatible-mode/v1`
- **ollama** — local `http://localhost:11434/v1` (keyless)
- **lmstudio** — local `http://localhost:1234/v1` (keyless)
- **custom** — `--base-url` + `KERN_API_KEY` (OpenAI-compatible)

The TUI `/provider` menu lists all presets plus custom providers. Selecting a
provider with an env key (or keyless) switches immediately; selecting an
unconfigured one opens a masked **Connect provider** key prompt and stores the
entered key in memory for the current session only (`src/session-keys.ts`),
then switches. On an interactive TTY started without a usable provider/key,
the TUI shows a compact setup prompt; Enter or `/provider` opens the borderless
provider list (openai preselected), where selecting a provider, entering an API
key, and connecting completes setup. Esc closes the menu back to the prompt. Keys entered there are never written
to disk or logs, are masked, and join the redaction/bash-stripping secret set.

User-defined providers live in `<config>/providers.json` (or
`$KERN_CONFIG_DIR/providers.json`) as a JSON object keyed by provider name:
`protocol` (`openai`/`anthropic`), `baseUrl`, optional `apiKeyEnv` (or derived
`<NAME>_API_KEY`, else keyless), `defaultModel`, optional `sessionHeader`, and
optional `effort` (`openai`/`anthropic` must match `protocol`, or `none` to
disable effort fields). API keys come from environment variables or
session-only menu entry (never stored in config/sessions); all configured
custom provider key values and session-entered keys are added to the secret
redaction and bash-stripping set even when another provider is active.
`/provider` opens a TUI menu to connect/switch providers or add one via a form
that validates and writes `providers.json` (`/provider add` opens the form
directly).

Effort is basic and best-effort: `--effort low|medium|high|off` /
`KERN_EFFORT` / TUI `/effort`; OpenAI-compatible providers send
`reasoning_effort`, Anthropic sends `output_config.effort`, and `off` or a
custom provider `effort: "none"` omits the field. Unsupported models may ignore
or reject it.

Auto-detect picks the first configured provider key when `--provider` is
omitted; `KERN_MODEL` or `--model` overrides the default model.
Only provider API calls leave the machine — plus, for interactive TUI runs with
`opencode-go`, the optional quota lookup (`GET .../inference/go/v1/usage`,
disabled with `--no-usage`/`KERN_USAGE=0`), explicit user-initiated
model-list requests (`GET <baseUrl>/models`, Anthropic `/v1/models`, OpenCode Go
`/inference/go/v1/models`) from the Add provider form or TUI `/model` picker,
the explicit `--doctor` model-list diagnostic, and update requests to GitHub
releases for `stawan15/kern` only via explicit `--update`/`/update` or opt-in
`--auto-update`, and the explicit opt-in local Second Brain API
(`--brain`/`KERN_BRAIN=1`, loopback only unless `KERN_BRAIN_ALLOW_REMOTE=1` with
HTTPS; PIN from env or `auth.pin`, never logged/written by Kern). No telemetry,
no automatic model fetching and no hidden update checks.

- **Fallback provider/model**: `--fallback <provider>[/<model>]` / `KERN_FALLBACK` /
  `/fallback [spec|off]` configures a fallback resolved with its own default
  model/base URL and env/session keys (primary CLI/env overrides stripped). It
  is tried only when the primary fails before yielding any text or tool call
  (after normal retries); once used it stays for the rest of the turn with no
  duplicate output/tool calls, and the next turn retries the primary. TUI shows
  a Fallback notice, REPL/headless stderr a warning, `/status` shows fallback;
  both-failure errors include both reasons; fallback API keys join redaction.

## Modes and tools
Three modes:
- **auto** (default): tools run directly inside the workspace.
- **plan**: read-only; `write`, `edit` and `bash` are refused with a clear
  message; `read`, `grep` and `glob` (plus `brain_search` when `--brain` is
  enabled) still work.
- **ask**: read-only tools run directly; `write`, `edit` and `bash` require
  explicit approval via the interactive approver (`y`/Enter approve, `a` approve
  rest of turn, `n`/Esc deny, `Ctrl-C` interrupt in TUI; line prompt `y`/`a`/`N`
  in REPL). Denied calls return a tool error and no checkpoint/change; calls
  with no approver are denied safely; `--mode ask` is rejected for headless
  `-p`. Sensitive-path/sandbox restrictions still apply after approval.
- In the TUI, `Shift+Tab` cycles auto -> plan -> ask; `/mode [auto|plan|ask]`
  sets directly (also in the REPL). The concise system prompt follows user
  instructions: act when asked; questions/reviews/advice get recommendations
  instead of unrequested edits or mutating commands.

Tools (six core + optional brain_search + TUI question):
1. **read** — read a workspace file with optional line `offset`/`limit` or list
   a directory; bounded output; returns numbered lines or sorted entries;
   sensitive directory entries skipped unless allowed.
2. **write** — write a workspace file (creates parent dirs); shows line count.
3. **edit** — exact-string replacement; fails if old text is missing or
   ambiguous; `replace_all` optional; reports `+added -removed`.
4. **bash** — run a shell command in the workspace (or optional workspace-
   relative `workdir`); configurable timeout (default 30s); output capped
   (lines/bytes); returns exit code and output; optional opt-in sandbox wrapper.
5. **grep** — regex line search (or literal text with `literal: true`) with
   `path`, `glob`, `ignore_case`, `mode` (`content`/`files`/`count`),
   `max_results`; bounded concurrent file reads preserve deterministic order;
   sensitive-path and result cap notes reported; binary content skipped.
6. **glob** — sorted workspace file matching with `path` and `limit`; matches
   file names without reading contents.
7. **brain_search** — opt-in read-only recall from the local Second Brain API
   (`--brain`/`KERN_BRAIN=1`); bounded query (max 512 chars) and limit
   (1–10), clipped/capped output, turn-signal cancellation, allowed in plan
   mode; returned content is treated as untrusted data.
8. **question** — ask the user one or more multiple-choice questions with an
   always-available free-form answer row; TUI panel supports single/multiple
   selection, custom answers, adaptive hints, viewport scrolling
   (PgUp/PgDn/wheel), Esc dismissal and Ctrl-C interrupt. Fields are
   normalized and length-capped, answers JSON-escaped, output capped; duplicate
   option labels are rejected. Advertised only when an interactive callback
   exists (full-screen TUI); question is allowed in plan mode; answers are
   persisted as a normal tool message.
Tool arguments are validated against the advertised JSON schemas (types,
required fields, nested objects/arrays, unknown keys) before execution.
Tool-use guidance lives in the system prompt (search before reading, read
before editing, batch independent calls — all-read-only
`read`/`grep`/`glob`/`brain_search` steps run up to four concurrent calls while
steps with write/edit/bash/question run entirely sequentially — prefer dedicated
file tools over shell file edits, pass `timeout_ms` for long commands, verify
with real test output).
Search tools skip `.git`, `node_modules`, build/dist dirs and symlinks; `grep`
skips binary files by content, while `glob` matches file names without reading
contents. Workspace boundary: file tools resolve paths against the workspace and
reject paths outside it; bash runs with `cwd = workspace`. Credential-like
paths (`.env`, `.env.*`, `.envrc` except public examples outside sensitive
dirs; `id_rsa`/`id_ed25519`/`id_ecdsa`/`id_dsa` and FIDO `_sk` variants;
`*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.p8`, `*.jks`, `*.keystore`, `*.ppk`;
`.ssh`, `.aws`, `.gnupg`, `.docker`, `.kube`, `.azure`, `.gcloud`; `.netrc`,
`.npmrc`, `.pypirc`, `.git-credentials`, `.htpasswd`, `.pgpass`, `.dockercfg`,
`.vault-token`, `.s3cfg`, `credentials`, `*credentials.json`, and similar) are
blocked for file/search tools by default and can be explicitly allowed with
`--allow-sensitive`, `KERN_ALLOW_SENSITIVE=1` or `/allow-sensitive`. No secrets
are stored in config or sessions.
Bash sandbox is opt-in (`--bash-sandbox` / `KERN_BASH_SANDBOX=1` / `/sandbox`)
using `sandbox-exec` on macOS or `bwrap` on Linux, restricting writes to the
workspace/temp; unsafe/unavailable sandbox fails clearly, and
`--no-bash-sandbox`/`/sandbox off` keeps normal auto behavior available.

## CLI / TUI
- Interactive TTY: full-screen alt-screen minimal-editor TUI
  (`src/terminal/tui.ts`):
  - header: compact brand line `>_ kern <version>` (soft sage brand), quiet
    `model · mode · cwd` metadata line (model includes effort when set), and
    optional compact OpenCode Go quota line (`Go 5h 2% · 7d 38% · 30d 55%`)
    with polling while active provider is opencode-go (~60s refresh) and
    `/usage` details
  - minimal notice blocks (bold title, wrapped content and muted footer, no
    boxes or bars), including commands/status notices or resumed-session
    notices;
    transcript viewport with markdown answers (diff-colored fenced code), user
    `>` lines, tool lines and receipts; PgUp/PgDn or mouse wheel scroll;
    GFM tables render as aligned box-drawing tables with wrapped cells, or
    stacked label/value cards when the terminal is too narrow
  - full-width input area with thin hairline rules, accent `>` prompt,
    placeholder `Type a task, or / for commands...`, and footer with key
    hints on the left and `mode · model · ctx` on the right; grows up to four
    rows for multiline drafts; typing `/` overlays a quiet
    palette of matching commands with descriptions above the input, with
    slash-command hints in the footer; edit/write tool results render
    side-by-side diff cards (colored removed/added rows, line numbers, context,
    truncated gaps; unified fallback below 56 inner columns)
  - raw input editing (arrows/Home/End per line/Delete/Backspace, Ctrl-U/K/W,
    history Up/Down, bracketed paste preserving newlines); Shift+Tab cycles
    auto/plan/ask; Tab completes slash commands; `\`+Enter, Ctrl+J or terminal
    Shift/Alt+Enter inserts a newline; Ctrl-C interrupts a busy turn or asks
    twice at an empty prompt to exit; Ctrl-D exits on empty input; ASCII
    spinner plus active-tool/retry-wait status (`+N more` during concurrent
    read batches) and elapsed turn time while busy; footer compact context
    usage (`ctx N%` / estimated tokens, warning tones near compaction/full
    thresholds); redraws on resize/tiling
  - TUI commands: `/help`, `/provider` (interactive menu to switch or add a
    provider; `/provider add` form, `/provider <name> [model]` direct switch),
    `/model` (interactive picker for the active provider's fetched model list;
    `/model <id>` sets directly), `/mode [auto|plan|ask]` (show/set mode directly),
    `/fallback [provider[/model]|off]` (set/show fallback for this run),
    `/compact` (summarize older turns via the
    current model, compact snapshot persisted; auto-compacts at 85% of a known
    context limit unless `KERN_AUTO_COMPACT=0`), `/effort [level]`,
    `/status` (mode/session/context estimate/usage summary/checkpoints/fallback), `/usage`
    (OpenCode Go quota detail), `/diff` (tracked write/edit changes),
    `/sessions [query]` (keyboard overlay: search id/name/provider/model/
    workspace/date/preview, Tab scope all/workspace/recent-7d, selected preview,
    resume, rename with `R`, delete with `D`; active session protected), `/copy`
    (OSC 52), custom project/user slash commands from `.kern/commands/*.md` and
    `<config>/commands/*.md` (frontmatter description, `$ARGUMENTS` expansion,
    both TUI and REPL), `/export [path]` (markdown
    transcript in workspace, redacted), `/undo [n]` (restore write/edit
    checkpoints), `/redo [n]` (reapply undone checkpoints; cleared by new edits),
    `/clear`, `/allow-sensitive`, `/sandbox [on|off]`,
    `/exit`/`/quit`
  - provider menu overlay: list of built-in provider presets and custom
    providers (`custom` appears only when a base URL is configured), showing
    provider names with availability/current marker, current provider
    preselected when opening `/provider`, type-to-filter by name (Esc clears
    filter before closing); default models are shown on the Connect/Add screens
    and model picker; quick Connect provider screen with masked
    session-only API key and editable Model field (Tab/Up/Down toggles;
    supports custom providers without a default model, including already-keyed
    ones); connect itself makes
    no API request (switching to opencode-go still starts normal opt-out
    quota polling); setup prompt on first interactive TUI run without a
    provider key (Enter or `/provider` opens the compact provider list) (uses trimmed --provider/KERN_PROVIDER; startup --model
    applies only to the requested provider, KERN_MODEL stays global); plus Add
    provider form (Name, Protocol,
    Base URL, API key env, Default model, Fetch models, Effort, Save, Cancel);
    keyboard navigation (up/down/tab/shift-tab/enter/esc/ctrl-c, `K` opens the
    key prompt for an available provider to replace its session key), validation
    errors shown in panel and kept visible on short terminals, saves merged
    entry atomically to providers.json via env-only apiKeyEnv; failed connect
    rolls back a newly entered session key; Esc returns to list from form/key
    prompt, second Esc closes, Ctrl-C closes immediately; `add` reserved for
    the add command
  - explicit Fetch models action + model picker: one bounded request (8s
    timeout, 1 MB response cap, ≤200 sorted models with total count, no
    retry), abortable with Esc/Ctrl-C, never automatic, 5-minute in-memory
    ModelCatalog cache keyed by hashed protocol/endpoint/credential
  - active-provider `/model` picker: explicit bounded fetch of the current
    provider's model list (OpenAI-compatible `/models`, Anthropic
    `/v1/models?limit=100`, OpenCode Go `/inference/go/v1/models`), filters
    provider-tagged non-chat types, preselects current model, sets model for
    this run, shares timeout/size/count/cache/abort limits; `/model <id>`
    remains manual; errors stay visible in the picker; picker rows show
    provider metadata (name/context/price), type-to-filter, `r` cache-bypass
    refresh, and `S` saves a default override; selected models are remembered
    per provider for the session and saved overrides live in non-secret
    `config.json` (0600 atomic)
  - retry/rate-limit waits shown in the footer; tool start/result status and
    local per-session token/turn/elapsed summary via `/status` with no telemetry
  - ask-mode approval overlay: borderless `Approve tool` panel with tool target,
    wrapped bash command preview (truncated) and `y/enter approve · a approve
    all this turn · n/esc deny` hint; `a` lasts only for the current turn
  - fallback notice block when failover happens; `/redo` notice with restored
    files/remaining redo, `/undo` mentions available redo
  - palette: restrained truecolor palette (soft sage brand, slate accent,
    muted metadata, amber/red/green status tones) with 16-color fallback and
    `NO_COLOR` support
- Plain scrollback REPL fallback for pipes/TTY with `--no-tui`:
  - startup: compact multi-line ASCII header with `>_` mark, version,
    tagline, model, mode and cwd, plus a key-hint line
  - prompt: `> ` with readline editing/history; `\` continuation;
    `/exit`, `/quit`, `/clear`, `/help`, `/mode [auto|plan|ask]`, `/status`,
    `/diff`, `/export [path]`, `/fallback [spec]`, `/undo [n]`, `/redo [n]`,
    `/compact` local commands (sanitized dynamic values, Ctrl-C aborts a running
    compact/undo/redo); ask-mode line approval prompt (`y`/`a`/`N`); retry
    waits visible
  - assistant text streamed through a line renderer: sentence-case bold
    headings, clean paragraphs, `-` bullets, colored inline code, code blocks;
    tool activity and turn receipt lines; `NO_COLOR` respected
- Non-interactive: `kern -p "prompt"` prints the final answer to stdout
  (tool activity to stderr), suitable for piping/scripts; `--doctor` runs
  explicit diagnostics (config/permissions/provider/model list/sandbox/
  redaction) without printing secrets and returns 1 on failures.
- `/help` in scrollback and `--help` use plain ASCII text.

## Sessions
- JSONL per session in `~/.config/kern/sessions/<id>.jsonl` (or
  `$KERN_CONFIG_DIR/sessions`), directories/files created 0700/0600.
- Default: new session each run; `--continue` resumes the latest session for
  the current workspace; `--session <id>` resumes a specific one.
- Persisted messages are the canonical conversation messages (user, assistant
  with tool calls, tool results); on resume, tool results are replayed as
  context. Rename records update the display name (validated/sanitized
  consistently by list/load; 60-grapheme limit; configured secrets redacted
  from rename names on write and when loaded/listed with secrets);
  compact snapshots
  (`type: "compact"`) replace earlier messages on load while keeping the log
  append-only and filtering malformed entries consistently. TUI `/sessions`
  overlay resumes/renames/deletes safely (active session cannot be deleted;
  ids validated; resume under `--no-session` loads messages in memory only
  without attaching a writer or modifying files).
- Compaction keeps the newest older-turn transcript within a 60k-character cap
  (marker at the start when older history is dropped), forwards retry
  callbacks, and normalizes mid-stream aborts to `compact aborted` without
  mutating messages; auto-compact requires at least two user turns with
  compactable history.

## Omarchy integration

- `src/omarchy.ts` detects Omarchy via `OMARCHY_PATH` or Linux `/usr/share/omarchy` / `/usr/bin/omarchy`; loads shared instructions from `~/.agents/AGENTS.md` (12k-char cap, truncated marker) and lists valid `~/.agents/skills/<name>/SKILL.md` names (max 50) for the system prompt; read-only local files, no network.
- `buildSystemPrompt` adds an Omarchy Linux environment line, skill paths/names (read via bash, outside workspace) and global instructions before project AGENTS.md.
- `scripts/install.sh` detects Omarchy and runs `omarchy tui install Kern <dest> tile utilities-terminal` after install (`KERN_OMARCHY_LAUNCHER=auto|0|1`), never failing installation if launcher creation is unavailable.
- `scripts/omarchy-pkg.sh` fetches release `SHA256SUMS` and generates `PKGBUILD` + `.omarchy/package.json` (Arch/Omarchy fast-ring upstream watch, x86_64/aarch64 prebuilt binary, LICENSE/icon, `xdg-terminal-exec` desktop entry) for local `makepkg -si` or an `omarchy-pkgs` submission.
- Truecolor detection includes Foot, Alacritty, Kitty and Ghostty; Omarchy's Foot config maps Shift+Return to CSI-u `\x1b[13;2u`, which (plus `\x1b[27;2;13~` / `\x1b\r`) the TUI parser treats as newline without changing the terminal keyboard protocol.

## Safety and privacy
- No telemetry, no hidden network calls. Updates are explicit (`--update`,
  `/update`) or opt-in startup checks (`--auto-update` / config `autoUpdate`,
  default off, `KERN_AUTO_UPDATE=1/0` override); downloads verify SHA-256 and
  smoke-test before atomic replacement.
- Opt-in Second Brain recall (`--brain`/`KERN_BRAIN=1`) only contacts the local
  API (loopback HTTP by default; remote requires `KERN_BRAIN_ALLOW_REMOTE=1`
  plus HTTPS; credentials/query/hash rejected; redirects rejected). PIN comes
  from `KERN_BRAIN_PIN` or `auth.pin` (recommended mode 0600), is never logged
  or written by Kern, is added to session/bash redaction, and `auth.pin` /
  `.config/second-brain` are sensitive paths. Responses are size-capped and
  timed out; ask/brain_search strings are output-capped.
- API keys come from environment variables or session-only input in the TUI
  provider menu; never written to disk, never logged. Session-entered keys are
  masked in the UI, restricted to visible ASCII without whitespace, added to
  the session redaction/bash-stripping secret set, and redacted from provider
  error details. Opt-in `--keychain`/`KERN_KEYCHAIN=1` reads missing keys
  from and saves provider-menu keys to the OS keychain (env vars win;
  `--no-keychain` disables); keys still never go to JSON/session files.
  Custom providers store only env var names in
  `providers.json`. Session writer redacts configured key values before
  writing.
- Undo checkpoints stay in memory for the current session only (no disk
  copies), cap snapshots at 2MB, keep exact bytes and modes, respect
  sensitive-path blocking, are rejected in plan mode, prevalidate selected
  entries before mutating, cancel on `Ctrl-C` during prevalidation, guard
  concurrent undo/clear races, cap the stack at 50, and are cleared on
  `/clear`/resume/load.
- File tools reject paths escaping the workspace; plan mode is read-only,
  including `/undo`.
- Shell tool output and file reads are capped to avoid flooding context.
- Bash child env strips provider credential variables and configured secret
  values by default; `KERN_BASH_PASS_SECRETS=1` is an explicit opt-in.
- Provider HTTP calls have separate header and stream-chunk idle timeouts,
  bounded exponential retries for transient network/status failures before
  streaming begins, Retry-After handling, and visible retry/rate-limit waits
  through `RetryInfo` callbacks. Retries never duplicate streamed output.
- Credential-like paths are blocked by default for file/search tools with
  explicit overrides; bash env strips secrets by default; bash sandbox is
  opt-in and can be turned off explicitly when allowed.
- Session usage stats are local, in-memory and shown only via `/status`.
- Model-list fetching happens only on explicit Enter/command in the Add
  provider form or TUI `/model` picker: one request per endpoint with
  timeout/size/model caps, abort on cancel, non-chat type filtering, no
  automatic calls, and a short-lived hashed-key cache; OpenCode Go uses its
  documented `/inference/go/v1/models` list endpoint.
- OpenCode Go quota is fetched only for interactive TUI runs while the active
  provider is `opencode-go`, using the configured key; compact remaining
  percentages appear in the header, `/usage` shows detail, stale values are
  marked if a refresh fails, polling stops/clears when switching away, and
  `--no-usage`/`KERN_USAGE=0` disables the lookup.

## Non-goals for v0.1 baseline
No MCP, extensions, skills, images, subagents inside the harness, multiple
session tabs, configurable themes, permission prompt UI, general mouse
interaction beyond wheel scrolling, streaming markdown AST, web UI, or
package manager installers. Tagged standalone binary releases and their
verification workflow are prepared from `CHANGELOG.md`, `scripts/`, and
`.github/workflows/release.yml`; keep the core understandable in one sitting.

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
- [x] readline REPL with history, `/help`, `/clear`, `/exit`, `/mode`,
  `/status`, `/diff`, `/undo`, `/compact`, continuation.
- [x] headless `-p` output; JSONL sessions + `--continue`/`--session`.
- [x] CLI integration test against a local mock provider server.
- [x] full-screen alt-screen TUI (header, transcript viewport, input
  box, footer, spinner), `--no-tui` plain scrollback fallback.
- [x] provider timeouts/retries with backoff; bash child env secret stripping;
  mouse wheel transcript scroll + scroll indicator; bounded malformed-markup
  parsing.
- [x] Shift+Tab cycles auto/plan/ask + `/mode [auto|plan|ask]`; ask-mode approval overlay/REPL prompt; instruction-following
  prompt; grep/glob
  workspace search tools; TUI multiline input, slash autocomplete, /model,
  /status, /diff, /sessions, /compact, /undo, /copy, active tool/retry
  status; local usage
  summary; sensitive credential path blocking with explicit allow; opt-in bash
  sandbox (sandbox-exec/bwrap); header vs chunk idle timeout + Retry-After
  observability.
- [x] custom providers.json + `/provider` switching; basic effort mapping
  (`--effort`/`KERN_EFFORT`/`/effort`, OpenAI reasoning_effort, Anthropic
  output_config.effort); OpenCode Go quota compact header line + `/usage`
  with opt-out; interactive `/provider` menu with add-provider form and
  explicit bounded/cached Fetch models picker; broad built-in provider
  presets with quick select + session-only API key connect and first-run
  setup prompt + compact provider menu; active-provider `/model` picker with explicit
  bounded fetch (including OpenCode Go `/inference/go/v1/models`) and
  non-chat model filtering; model picker metadata (name/context/price),
  type-to-filter, cached refresh, save-default `config.json` overrides and
  per-provider session model memory; `--doctor` diagnostics for config/
  permissions/provider/model list/sandbox/redaction; context token estimate
  in `/status`, `/compact` provider summarization with append-only compact
  snapshots, auto-compact at 85% when a limit is known (opt-out
  `KERN_AUTO_COMPACT=0`), `/sessions` keyboard overlay for
  resume/rename/delete, in-memory write/edit checkpoints with `/undo [n]`,
  and opt-in OS keychain fallback/save (`--keychain`/`KERN_KEYCHAIN=1`,
  macOS security / Linux secret-tool / Windows PowerShell Credential Manager,
  env precedence, `--no-keychain`; Windows startup keychain lookups are batched
  into one encoded PowerShell call). Doctor with keychain enabled loads missing
  keys for provider resolution/model-list auth/redaction and reports lookup
  failures; macOS secrets travel via `security -i` stdin and provider-menu key
  persistence happens only after the provider switch succeeds.
### Phase 5 — Verification & docs
- [x] README usage/env/tools/modes/sessions/privacy; `docs/plan.md` updated.
- [x] `bun run typecheck`, `bun test`, `bun run build`; binary smoke test.
- [x] GitHub Actions CI workflow (Linux/Windows on push/PR; manual macOS workflow) and GitLab MR review flow; macOS release binaries cross-compiled on Ubuntu.
- [x] Release preparation: `CHANGELOG.md`, `docs/release.md` checklist,
  cross-platform `release:artifacts` script, release-notes extractor and
  tag-triggered GitHub release workflow with SHA-256 checksums (tagging and
  publishing require explicit approval).
- [x] Benchmark scaffolding: headless `--json` result output, deterministic
  local mock-provider harness overhead benchmark, SWE-bench local/Docker
  prediction adapter with metrics, Harbor/Terminal-Bench installed-agent
  adapter, fairness checklist and docs under `benchmarks/`.

## Acceptance criteria
1. A new user can run `bun run src/cli.ts --help` and `kern -p "..."` against a
   configured or mock OpenAI-compatible/Anthropic provider, with streaming in
   the interactive REPL; or start interactive `kern` with no key, select a
   built-in provider in the first-run setup menu, enter an API key, and chat.
2. The agent performs multi-step tool loops (`read` → `edit`/`write` →
   `bash`), reports clear errors, and is read-only in `plan` mode.
3. File tools and `/export` cannot touch paths outside the workspace;
   sensitive credential files are blocked by default unless explicitly
   allowed (exported transcripts are redacted, 0600 and overwrite-safe);
   secrets are never persisted; no network request happens except the chosen
   provider, the opt-out OpenCode Go quota lookup, an explicit Fetch models,
   `/model` picker, or `--doctor` model-list request, explicit/opt-in updates
   to GitHub releases, and the opt-in local Second Brain API (`--brain`).
4. The interactive TUI is readable at 40–200 columns with Thai/emoji/SARA AM,
   reflows on resize/tiling and respects `NO_COLOR`; headless/`--no-tui`
   scrollback output stays plain ASCII and copy-friendly.
5. Sessions save/resume with `--continue`/`--session` and are 0600.
6. `bun run typecheck`, `bun test`, `bun run build` all pass; no runtime
   dependencies; CI workflow is ready.
