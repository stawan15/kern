<p align="center">
  <img src="assets/logo.svg" alt="Kern" width="460">
</p>

<p align="center">A small, clean coding harness for the terminal.</p>

Kern takes a plain problem statement, streams an answer, and uses four tools to
read, write, edit and run code in the current project. It runs on Bun with
TypeScript (strict ESM), has zero runtime dependencies, and opens a full-screen
alt-screen terminal UI on interactive TTYs, inspired by Antigravity CLI. Piped
runs, `-p`, and `--no-tui` use a plain line-based scrollback interface instead.
No telemetry, no update checks.

## Requirements

- [Bun](https://bun.sh) 1.3+ (developed on Bun 1.4)

## Quick start

```sh
bun install
bun run src/cli.ts
```

Set a provider API key (or use the keyless `ollama` / `lmstudio` presets):

```sh
OPENAI_API_KEY=sk-... bun run src/cli.ts
ANTHROPIC_API_KEY=sk-ant-... bun run src/cli.ts --provider anthropic --model claude-sonnet-4-5
OPENCODE_API_KEY=oc_sk_... bun run src/cli.ts --provider opencode-go --model deepseek-v4.1-flash
bun run src/cli.ts --provider ollama --model qwen3-coder
```

One-shot, pipe-friendly mode (final answer on stdout, tool activity on stderr):

```sh
bun run src/cli.ts -p "summarize this repo"
```

Build a standalone binary:

```sh
bun run build
./dist/kern --help
```

## Providers

Presets are selected with `--provider` or `KERN_PROVIDER`. When omitted, Kern
picks the first configured provider key in this order:
`openai`, `anthropic`, `openrouter`, `groq`, `deepseek`, `xai`, `mistral`,
`gemini`, `opencode-go`. If `KERN_BASE_URL` is set without a provider, `custom`
is used.

| provider | protocol | default base URL | API key env |
| --- | --- | --- | --- |
| `openai` | OpenAI-compatible | `https://api.openai.com/v1` | `OPENAI_API_KEY` |
| `anthropic` | Anthropic Messages | `https://api.anthropic.com` | `ANTHROPIC_API_KEY` |
| `opencode-go` | OpenAI-compatible | `https://opencode.ai/inference/go/openai/v1` | `OPENCODE_API_KEY` (or `OPENCODE_GO_API_KEY`) |
| `openrouter` | OpenAI-compatible | `https://openrouter.ai/api/v1` | `OPENROUTER_API_KEY` |
| `groq` | OpenAI-compatible | `https://api.groq.com/openai/v1` | `GROQ_API_KEY` |
| `deepseek` | OpenAI-compatible | `https://api.deepseek.com` | `DEEPSEEK_API_KEY` |
| `xai` | OpenAI-compatible | `https://api.x.ai/v1` | `XAI_API_KEY` |
| `mistral` | OpenAI-compatible | `https://api.mistral.ai/v1` | `MISTRAL_API_KEY` |
| `gemini` | OpenAI-compatible | `https://generativelanguage.googleapis.com/v1beta/openai` | `GEMINI_API_KEY` |
| `ollama` | OpenAI-compatible | `http://localhost:11434/v1` | keyless |
| `lmstudio` | OpenAI-compatible | `http://localhost:1234/v1` | keyless |
| `custom` | OpenAI-compatible | `--base-url` required | `KERN_API_KEY` (optional) |

Overrides:
- `--provider <name>` / `KERN_PROVIDER`
- `--model <id>` / `KERN_MODEL`
- `--base-url <url>` / `KERN_BASE_URL`
- `--max-steps <n>` / `KERN_MAX_STEPS` (default 40 per turn)
- `KERN_TIMEOUT_MS` — per-attempt provider timeout in ms (default 300000)
- `KERN_MAX_RETRIES` — transient retry count (default 2, range 0–10)
- `KERN_RETRY_DELAY_MS` — retry backoff base in ms (default 500, max 60000)

Provider requests retry transient failures (network errors, timeouts, HTTP
408/425/429/500/502/503/504) with exponential backoff, honoring `Retry-After`;
each backoff delay and `Retry-After` value is capped at 10 seconds.
Non-retryable 4xx responses and user aborts fail immediately. Retries happen
before any streamed event is yielded, so partial answers are never duplicated.
The timeout bounds each attempt including its streamed body, so long
high-effort turns can raise `KERN_TIMEOUT_MS`.

API keys are read from the environment only. They are never written to disk
or logged, and are redacted from session files.

`opencode-go` uses an OpenCode Go subscription and a Console personal/service
API key from a workspace with Go enabled. Kern sends `User-Agent: kern/<version>`
and a stable `x-opencode-session` header (derived from the Kern session id, or
random per run with `--no-session`) as required by OpenCode Go. The default
model is `deepseek-v4.1-flash`; override it with `--model` (for example
`kimi-k3`, `qwen3.8-max`).

## CLI

```
kern [options]
kern -p "prompt" [options]
```

| option | meaning |
| --- | --- |
| `--provider <name>` | provider preset |
| `--model <id>` | model id (default from preset; env `KERN_MODEL`) |
| `--base-url <url>` | override provider API base URL |
| `--mode <mode>` | `auto` (default) or `plan` (read-only) |
| `-p, --print <text>` | run one prompt without the interactive REPL |
| `-c, --continue` | resume the latest session for this workspace |
| `--session <id>` | resume a specific session id |
| `--no-session` | do not save this conversation |
| `--no-tui` | use the plain scrollback REPL instead of the full-screen TUI |
| `--max-steps <n>` | maximum model steps per turn |
| `-h, --help` | show help |
| `-v, --version` | show version |

Interactive commands:

- `/help` — show commands (help card in the TUI, list in scrollback)
- `/clear` — clear the conversation and start a new session
- `/exit`, `/quit` — leave Kern

Full-screen TUI keys:

- `Enter` send · `Up`/`Down` history · `Left`/`Right`/`Home`/`End` edit
- `Backspace`/`Delete`, `Ctrl-U`/`Ctrl-K`/`Ctrl-W` clear line parts
- `PgUp`/`PgDn` or mouse wheel scroll transcript (`Shift`+drag selects/copies text while mouse reporting is active) · `Esc` dismiss welcome/notice cards · bracketed paste
- `Ctrl-C` interrupts a busy turn; press it twice at an empty prompt to quit
- `Ctrl-D` exits when the input is empty

In the plain scrollback fallback, end a line with `\` to continue on the next
line; `Ctrl-C` interrupts a turn and twice at an empty prompt exits.

## Interface

On an interactive TTY, Kern opens a full-screen alt-screen TUI inspired by
Antigravity CLI. The header pairs a block `>_` mark with the version, tagline,
model and mode/cwd; the transcript viewport streams markdown, tool lines and
receipts; a full-width input box and status footer anchor the bottom. It
redraws on resize/tiling.

Colors use a truecolor dark palette (Google-style blue/green/yellow/red/grey)
when supported (`COLORTERM=truecolor`/`24bit`, Ghostty, iTerm, WezTerm, VS Code,
Warp, Windows Terminal), with a 16-color fallback. `NO_COLOR` and `TERM=dumb`
disable styling. `TERM=dumb`, non-VT legacy Windows consoles and non-TTY runs
fall back to the plain scrollback UI automatically; pass `--no-tui` to force it.

```text
  ██        kern 0.1.0
    ██      terminal coding harness
      ██    opencode-go/deepseek-v4.1-flash
    ██      auto · /Users/you/kern
  ██  ████

  │ kern 0.1.0
  │ A small, clean coding harness for the terminal.
  │ esc to dismiss · /help for commands

  > add a --json flag to the CLI

  Plan

  I will update `src/args.ts` and add a test.

    read   src/args.ts  184 lines
    edit   src/args.ts  +12 -1
    bash   bun test  ok  1.4s

    ok  3.2s  3 tools  2.4k in / 412 out

──────────────────────────────────────────────────────────────────────────────
  > Ask Kern to build, fix or explain...
──────────────────────────────────────────────────────────────────────────────
  ? /help for commands                  auto · opencode-go/deepseek-v4.1-flash
```

While a turn is busy the input shows `working...`, the footer shows an ASCII
spinner plus `ctrl+c interrupt`, and tool activity streams into the transcript.
`/help` adds a dismissible commands card; resuming a session shows a Session
card. GFM pipe tables render as aligned box-drawing previews with wrapped
cells and column alignment; when the terminal is too narrow (or the table has
too many columns), Kern falls back to stacked `Header: value` cards.

### Scrollback fallback (`--no-tui`, pipes, `-p`)

When stdin/stdout is not a TTY, or `--no-tui` is passed, Kern uses a compact
line-based scrollback interface instead. The header is an ASCII mark plus
tagline, model, mode and workspace; tool calls get one aligned line each, and
every turn ends with a quiet receipt:

```text
  >_  kern 0.1.0
      terminal coding harness

      model  opencode-go/deepseek-v4.1-flash
      mode   auto
      cwd    /Users/you/kern
  enter send  |  /help commands  |  ctrl+c interrupt

> add a --json flag to the CLI

  read   src/args.ts  184 lines
  edit   src/args.ts  +12 -1
  bash   bun test  ok  1.4s

  ok  3.2s  3 tools  2.4k in / 412 out
```

Scrollback marks stay plain ASCII and copy-friendly. Brand assets live in
`assets/`:

- `assets/logo.svg` / `assets/logo.png` - horizontal lockup for README and docs
- `assets/logo-mark.svg` / `assets/logo-mark.png` - square terminal mark
- `assets/logo.txt` - plain-text mark

## Modes and tools

Only two modes exist:

- **auto** (default): tools run without permission prompts inside the workspace.
- **plan**: read-only; `write`, `edit` and `bash` are refused with a clear
  message and the model is told to produce a plan instead. `read` still works.

Tools:

- `read` — read a UTF-8 file inside the workspace, numbered lines with optional
  `offset` and `limit`; output is capped.
- `write` — create or replace a file inside the workspace; creates parent
  directories.
- `edit` — exact string replacement; fails when the old text is missing or
  ambiguous unless `replace_all` is true.
- `bash` — run a command through the system shell (`/bin/sh` on macOS/Linux,
  `cmd.exe` on Windows) in the workspace root with a timeout (default 30s, max
  300s) and capped output.

File tools reject paths that escape the workspace, including through symlinks.
`bash` starts in the workspace root but is a normal shell command, not a
sandbox: it can still access anything your user account can access. Use `plan`
mode or review commands when you need a read-only guarantee.

## Sessions

Sessions are stored as JSONL in `~/.config/kern/sessions/<id>.jsonl`, or
`$KERN_CONFIG_DIR/sessions` when `KERN_CONFIG_DIR` is set. Directories are
created `0700` and files `0600`. Each session stores a metadata line and the
canonical conversation messages (including tool calls and tool results).

- Default: a new session is created for each run.
- `--continue`: resume the latest session for the current workspace.
- `--session <id>`: resume a specific session.
- `--no-session`: keep the conversation in memory only.

API key values found in known `*_API_KEY` / `KERN_*KEY*` environment variables,
plus the active provider API key, are replaced with `[REDACTED]` before
messages are written (regardless of key length).

## Privacy and safety

- No telemetry, no update checks, no background network calls. The only
  outbound HTTP requests are chat completion requests to the provider you
  configure.
- File tools stay inside the workspace (including symlink resolution checks).
- Plan mode is read-only at the tool execution layer, not just in the prompt.
- Tool output, file reads and shell output are capped.
- `bash` removes provider credential env vars (`*_API_KEY`, `KERN_*KEY*`) and
  configured secret values from its child environment by default. Set
  `KERN_BASH_PASS_SECRETS=1` only if a project command genuinely needs them.
- Provider requests time out and retry transient failures with bounded
  backoff; retries never duplicate already-streamed output.
- The project `AGENTS.md` in the current workspace is loaded into the system
  prompt (up to 12,000 characters).

## Development

```sh
bun run typecheck
bun test
bun run build
```

Tests are deterministic and offline: providers are exercised against local mock
HTTP/SSE servers, file/session tests use temporary directories, and TUI tests
cover ANSI wrapping, frame layout, key parsing and input/history state.

Repository workflow: **plan -> process -> MR -> review -> approve -> merge**.
See `AGENTS.md` and `docs/plan.md`, and the role files in `.opencode/agents/`.

## License

MIT
