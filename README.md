<p align="center">
  <img src="assets/logo.svg" alt="Kern" width="460">
</p>

<p align="center">A small, clean coding harness for the terminal.</p>

<p align="center">
  <a href="https://stawan15.github.io/kern/">Website</a> ·
  <a href="https://github.com/stawan15/kern">GitHub</a> ·
  <a href="https://github.com/stawan15/kern/releases">Releases</a>
</p>

Kern takes a plain problem statement, streams an answer, and uses six core tools
to read, write, edit, run code, search file contents (`grep`) and find files
(`glob`) in the current project, plus an interactive `question` tool in the
full-screen TUI for structured clarification. It runs on Bun with TypeScript (strict ESM),
has zero runtime dependencies, and opens a minimal full-screen alt-screen terminal
UI on interactive TTYs. Piped runs, `-p`, and
`--no-tui` use a plain line-based scrollback interface instead. No telemetry or
hidden calls; updates are opt-in (`--update` or `--auto-update`).

## Requirements

- [Bun](https://bun.sh) 1.3+ (developed on Bun 1.4) for running from source and
  building; prebuilt release binaries are standalone and do not need Bun.

## Install

### Quick install (macOS and Linux)

One command from the public GitHub repository:

```sh
script=$(mktemp "${TMPDIR:-/tmp}/kern-install.XXXXXX") || exit 1
trap 'rm -f "$script"' EXIT HUP INT TERM
curl -fsSL https://raw.githubusercontent.com/stawan15/kern/main/scripts/install.sh -o "$script" \
  && sh "$script"
```

Or from a clone of the repository:

```sh
./scripts/install.sh            # install the latest release
./scripts/install.sh v0.7.0     # or a specific version (0.7.0 also works)
```

For a fork, or a private mirror, set `KERN_REPO=<owner>/kern`. Private
repositories also need an authenticated GitHub CLI to fetch the installer:

```sh
script=$(mktemp "${TMPDIR:-/tmp}/kern-install.XXXXXX") || exit 1
trap 'rm -f "$script"' EXIT HUP INT TERM
gh api "repos/<owner>/kern/contents/scripts/install.sh?ref=main" \
  -H "Accept: application/vnd.github.raw" > "$script" \
  && KERN_REPO=<owner>/kern sh "$script"
```

The installer detects macOS/Linux and arm64/x64, downloads the release binary
and `SHA256SUMS` (using authenticated `gh` when available with a `curl`
fallback), verifies the SHA-256 checksum, smoke-tests the downloaded binary
against the requested version, then atomically installs `kern` into
`~/.local/bin` (override with `KERN_INSTALL_DIR=/path`), and prints a PATH hint
if needed. Pass a version as the first argument or via `KERN_VERSION=v0.7.0`;
use `KERN_REPO=<owner>/kern` for fork clones. Versions must be
`vMAJOR.MINOR.PATCH` (or bare `MAJOR.MINOR.PATCH`). Windows uses the manual
steps below.

### Omarchy

Kern works natively on [Omarchy](https://omarchy.org) (Arch Linux with
Hyprland/Wayland). The one-command installer detects Omarchy and, after
installing the verified binary to `~/.local/bin` (already on Omarchy's PATH),
creates a `Kern` TUI launcher with `omarchy tui install Kern <binary> tile
utilities-terminal` so it appears in the app launcher (`Super + Space`). Set
`KERN_OMARCHY_LAUNCHER=0` to skip launcher creation, or `=1` to force it.

- **Shared agent instructions**: when `OMARCHY_PATH` is set (or the Linux
  install paths `/usr/share/omarchy` / `/usr/bin/omarchy` exist), Kern loads
  `~/.agents/AGENTS.md` into the system prompt and lists skill directories with
  a `SKILL.md` under `~/.agents/skills` so the model can read matching skills
  with `bash` (those paths are outside the workspace). A concise
  `Environment: Omarchy Linux` line is added for the model; nothing is written
  and no extra network requests are made.
- **Terminals**: truecolor is detected for Omarchy's Foot (default) plus
  Alacritty, Ghostty and Kitty; OSC 52 `/copy` works in Foot and the other
  terminals. Omarchy's Foot config maps `Shift+Return` to CSI-u (`\x1b[13;2u`)
  and the TUI parser already treats that and `\x1b[27;2;13~` / `\x1b\r` as
  newline (no terminal protocol change is required).
- **Optional tools**: Omarchy includes `wl-clipboard`, `libsecret` (for
  `--keychain` via `secret-tool`) and `zsh`; `--bash-sandbox` still needs
  `bubblewrap` (`bwrap`) available on PATH.
- **Arch/Omarchy package recipe**: generate a ready `PKGBUILD` +
  `.omarchy/package.json` for a release (uses the published binary checksums,
  includes `/usr/bin/kern`, MIT license, icon and an `xdg-terminal-exec`-based
  desktop entry):

  ```sh
  ./scripts/omarchy-pkg.sh v0.7.0 packaging/omarchy/kern
  (cd packaging/omarchy/kern && makepkg -si)
  ```

  Pass `KERN_SHA256SUMS=dist/release/SHA256SUMS` with an explicit version to
  generate from local artifacts instead of downloading release checksums
  (`latest` requires the network lookup; `KERN_REPO` overrides the repo for
  forks). To publish in Omarchy's curated package repository, copy the
  generated `kern` folder into the `omacom/omarchy-pkgs` repository at
  `pkgbuilds/kern/` and open a PR there (after acceptance, install with
  `omarchy pkg add kern` and updates arrive with `omarchy update`). Omarchy's
  built-in agents panel/default-agent list is curated upstream; local install
  and the TUI launcher work immediately.

### Manual prebuilt binaries

GitHub releases for `v*` tags attach standalone binaries and `SHA256SUMS`:

| platform | asset |
| --- | --- |
| macOS arm64 | `kern-darwin-arm64` |
| macOS x64 | `kern-darwin-x64` |
| Linux x64 | `kern-linux-x64` |
| Linux arm64 | `kern-linux-arm64` |
| Windows x64 | `kern-windows-x64.exe` |

Download the asset for your platform plus `SHA256SUMS`, verify the checksum,
then make the binary executable and put it on `PATH`:

```sh
# Linux (replace the asset name for arm64)
grep kern-linux-x64 SHA256SUMS > kern-linux-x64.sha256
sha256sum -c kern-linux-x64.sha256
chmod +x kern-linux-x64
mkdir -p ~/.local/bin
mv kern-linux-x64 ~/.local/bin/kern
# ensure ~/.local/bin is on PATH

# macOS (replace the asset name for x64)
grep kern-darwin-arm64 SHA256SUMS > kern-darwin-arm64.sha256
shasum -a 256 -c kern-darwin-arm64.sha256
chmod +x kern-darwin-arm64
mkdir -p ~/.local/bin
mv kern-darwin-arm64 ~/.local/bin/kern
# ensure ~/.local/bin is on PATH
```

```powershell
# Windows PowerShell (run in the folder containing the downloads)
$expected = ((Select-String -Path .\SHA256SUMS -Pattern 'kern-windows-x64\.exe').Line -split '\s+')[0]
$actual = (Get-FileHash .\kern-windows-x64.exe -Algorithm SHA256).Hash.ToLower()
if ($actual -ne $expected) { throw "SHA-256 mismatch" }
```

```sh
kern --version
```

Release binaries are built by `.github/workflows/release.yml` on `v*` pushed
tags; the publish job is skipped for `workflow_dispatch` and for non-tag refs.
`workflow_dispatch` builds workflow artifacts without publishing. Public
GitHub release assets are downloadable without authentication; private forks or
mirrors follow their own repository visibility. See `docs/release.md` for the
maintainer release checklist.

### Updates

Compiled release binaries can update themselves from GitHub releases with
SHA-256 verification:

```sh
kern --update          # check, verify and install the latest release now
kern --auto-update     # enable startup auto-updates (saved in config.json)
kern --no-auto-update  # disable startup auto-updates
```

`--update` (and `/update` in the TUI or scrollback REPL) resolves the latest
GitHub release, downloads the matching platform asset plus `SHA256SUMS`,
verifies the SHA-256 hash, smoke-tests the staged binary with `--version`, then
atomically replaces the running executable. It never touches an existing
binary if any step fails. Auto-updates are **opt-in**: when enabled, Kern checks
GitHub releases on startup, installs a newer release the same way, and re-execs
the new binary (failed checks are silent). `KERN_AUTO_UPDATE=1/0` overrides the
saved setting for one run; `/update auto on|off` toggles it in the TUI/REPL.
Self-update requires the compiled binary (not `bun run src/cli.ts`) and is not
supported on Windows, which uses the manual release asset below. Update
requests go only to `github.com/stawan15/kern/releases`.

## Quick start

```sh
bun install
bun run src/cli.ts
```

On an interactive TTY, running `kern` with no provider configured shows a
compact setup prompt; press Enter (or run `/provider`) to open the minimal
provider list, pick a built-in provider, enter its API key, and start. Keys
entered in the menu stay in memory for that session only; set an environment
variable to skip the prompt next time.

Or set a provider API key (keyless `ollama` / `lmstudio` also work):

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

Add `--json` with `-p` to get one machine-readable result object (text, usage,
steps, tool events, errors, retries) for scripts and benchmarks; see
`benchmarks/README.md`.

Build a standalone binary for the current platform:

```sh
bun run build
./dist/kern --help
```

Build release artifacts for all supported targets into `dist/release/`
(binaries plus `SHA256SUMS`):

```sh
bun run release:artifacts
```

## Providers

Presets are selected with `--provider` or `KERN_PROVIDER`. When omitted, Kern
picks the first configured provider key in this order:
`openai`, `anthropic`, `openrouter`, `groq`, `deepseek`, `xai`, `mistral`,
`gemini`, `opencode-go`, `moonshot`, `zai`, `minimax`, `together`,
`fireworks`, `cerebras`, `perplexity`, `dashscope`. If `KERN_BASE_URL` is set
without a provider, `custom` is used. The TUI `/provider` menu lists every
provider preset and whether a key is configured; default models appear on the
**Connect provider** and **Add provider** screens and in the `/model` picker,
so you can select a provider and enter its API key without creating a custom
provider.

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
| `moonshot` | OpenAI-compatible | `https://api.moonshot.ai/v1` | `MOONSHOT_API_KEY` |
| `zai` | OpenAI-compatible | `https://api.z.ai/api/paas/v4` | `ZAI_API_KEY` |
| `minimax` | OpenAI-compatible | `https://api.minimax.io/v1` | `MINIMAX_API_KEY` |
| `together` | OpenAI-compatible | `https://api.together.xyz/v1` | `TOGETHER_API_KEY` |
| `fireworks` | OpenAI-compatible | `https://api.fireworks.ai/inference/v1` | `FIREWORKS_API_KEY` |
| `cerebras` | OpenAI-compatible | `https://api.cerebras.ai/v1` | `CEREBRAS_API_KEY` |
| `perplexity` | OpenAI-compatible | `https://api.perplexity.ai` | `PERPLEXITY_API_KEY` |
| `dashscope` | OpenAI-compatible | `https://dashscope-intl.aliyuncs.com/compatible-mode/v1` | `DASHSCOPE_API_KEY` |
| `ollama` | OpenAI-compatible | `http://localhost:11434/v1` | keyless |
| `lmstudio` | OpenAI-compatible | `http://localhost:1234/v1` | keyless |
| `custom` | OpenAI-compatible | `--base-url` required | `KERN_API_KEY` (optional) |

Overrides:
- `--provider <name>` / `KERN_PROVIDER`
- `--model <id>` / `KERN_MODEL`
- `--fallback <provider[/model]>` / `KERN_FALLBACK` (`off` disables; see Fallback provider below)
- `--effort <low|medium|high|off>` / `KERN_EFFORT` (default off)
- `--base-url <url>` / `KERN_BASE_URL`
- `--no-usage` / `KERN_USAGE=0` — disable OpenCode Go quota lookup in the TUI
- `--max-steps <n>` / `KERN_MAX_STEPS` (default 100 per turn)
- `KERN_HEADER_TIMEOUT_MS` — wait for provider response headers (default 300000)
- `KERN_CHUNK_TIMEOUT_MS` — idle gap allowed between streamed response chunks
  (default 300000); `KERN_TIMEOUT_MS` is still supported as a legacy fallback
  that sets both timeouts
- `KERN_MAX_RETRIES` — transient retry count (default 2, range 0–10)
- `KERN_RETRY_DELAY_MS` — retry backoff base in ms (default 500, max 60000)
- `KERN_ALLOW_SENSITIVE=1` — allow credential-like files (same as `--allow-sensitive`)
- `KERN_BASH_SANDBOX=1` — run bash in the opt-in filesystem sandbox (same as
  `--bash-sandbox`)
- `KERN_AUTO_COMPACT=0` — disable automatic context compaction in the TUI
- `KERN_AUTO_UPDATE=1|0` — override the saved startup auto-update setting for this run
- `KERN_BRAIN=1` — enable opt-in Second Brain recall (same as `--brain`); `KERN_BRAIN_URL` (default `http://127.0.0.1:4777`), `KERN_BRAIN_PIN`, `KERN_BRAIN_PIN_FILE`, `KERN_BRAIN_ALLOW_REMOTE=1` configure the client

Provider requests use a header timeout and bounded retries for transient
network/timeout/status failures (HTTP 408/425/429/500/502/503/504) with
exponential backoff, honoring `Retry-After` (capped at 10 seconds). Once
headers arrive, the timeout switches to a per-chunk idle timeout so long
streaming answers can continue as long as chunks keep arriving; a stalled
stream fails without retrying and never duplicates already-streamed text.
Non-retryable 4xx responses and user aborts fail immediately. Retry and
rate-limit waits are shown in the TUI footer, plain REPL and `-p` stderr.

API keys are read from environment variables, or can be entered in the TUI
provider menu for the current session only (kept in memory, masked, and never
written to disk or logs). Keys are redacted from session files and added to
the bash secret-stripping set.

`opencode-go` uses an OpenCode Go subscription and a Console personal/service
API key from a workspace with Go enabled. Kern sends `User-Agent: kern/<version>`
and a stable `x-opencode-session` header (derived from the Kern session id, or
random per run with `--no-session`) as required by OpenCode Go. The default
model is `deepseek-v4.1-flash`; override it with `--model` (for example
`kimi-k3`, `qwen3.8-max`) or open `/model` in the TUI to pick from the live
OpenCode Go model list.

### Fallback provider

Configure a fallback provider/model with `--fallback <provider>[/<model>]`,
`KERN_FALLBACK`, or `/fallback` in the TUI/REPL (use `/fallback off` or
`--fallback off` to disable for a run). The fallback resolves with its own
provider default model/base URL (plus saved model overrides) and normal env or
session keys; primary CLI/env model/base-url overrides do not leak into it.

Failover happens only when the primary fails **before** streaming any text or
tool call — for example rate limits, HTTP errors, header/chunk timeouts,
network failures or an early stream error. Existing retry/backoff behavior runs
first; once a fallback succeeds, the rest of that turn stays on the fallback to
avoid repeated failed calls, and the next turn tries the primary again. If the
primary has already emitted text or tool calls, the failure is reported instead
of retrying on the fallback (no duplicated output or tool calls). A successful
request never touches the fallback. Fallback use is shown as a `Fallback`
notice in the TUI, a warning line in the REPL stdout or headless stderr, and `/status`
shows the configured fallback. Additional provider keys used by a fallback are
added to session/bash redaction. If both fail, the error includes both reasons.
Fallback is not a hidden network call: it uses only the explicitly configured
provider/model and key you provided.

### Custom providers

Add your own OpenAI-compatible or Anthropic-compatible providers in
`~/.config/kern/providers.json` (or `$KERN_CONFIG_DIR/providers.json`):

```json
{
  "my-api": {
    "protocol": "openai",
    "baseUrl": "https://example.com/v1",
    "apiKeyEnv": "MY_API_KEY",
    "defaultModel": "my-model"
  },
  "local-anthropic": {
    "protocol": "anthropic",
    "baseUrl": "http://localhost:8080",
    "defaultModel": "claude-local",
    "effort": "none"
  }
}
```

Fields:

- `protocol`: `"openai"` (default) or `"anthropic"`.
- `baseUrl`: required HTTP(S) endpoint URL (no embedded `user:pass@`
  credentials; use `apiKeyEnv` instead).
- `apiKeyEnv`: optional env var holding the key. If omitted, Kern checks
  `<NAME>_API_KEY` derived from the provider name and otherwise treats it as
  keyless (useful for local servers). Keys are never read from the JSON file.
- Provider names starting with a letter or number and using letters, numbers,
  `.`, `_` or `-` are valid; `add` is reserved for `/provider add`.
- `defaultModel`: optional default model; otherwise pass `--model`/`KERN_MODEL`.
  The Add provider menu can also fetch and pick from the provider's model list
  on explicit request.
- `sessionHeader`: optional header name that receives the stable session id.
- `effort`: optional; must match `protocol` (`"openai"` or `"anthropic"`) or be
  `"none"` to stop sending effort fields for endpoints that reject them.
  Defaults to matching the protocol.

Built-in provider names cannot be redefined. Use `--provider <custom-name>` at
startup, or in the TUI run `/provider` to open the provider menu (select a
provider to switch — entering its API key in memory for this session if no env
key is set — or **Add provider** to fill a form that writes `providers.json`
for you). `/provider add` opens the form directly, and
`/provider <name> [model]` switches directly. All custom provider key env
values are treated as secrets for bash env stripping and session redaction,
even when that provider is not currently active.

### Model effort

`--effort low|medium|high` (or TUI `/effort`) is a basic best-effort mapping:

- OpenAI-compatible providers send `reasoning_effort` in the request body.
- Anthropic sends `output_config.effort`.
- `off` (default) omits the field entirely; custom providers can disable it
  with `"effort": "none"`.
- Provider/model support varies — unsupported models may ignore the field or
  return an API error; switch back with `--effort off` or `/effort off`.

### OpenCode Go quota display

When running the TUI with `opencode-go`, Kern fetches the account quota from
OpenCode's usage endpoint in the background and shows a compact line in the
header:

```text
  Go 5h 2% · 7d 38% · 30d 55%
```

Percentages are the remaining quota for the rolling 5-hour, weekly and monthly
windows. `/usage` shows each window with its reset countdown; the header
refreshes about once a minute. Polling runs only while the active provider is
`opencode-go`, starts automatically when you switch to it with `/provider`,
stops and clears when you switch away, and marks values stale if a later
refresh fails. This quota lookup is an additional background request: it uses
the configured `opencode-go` key and can be disabled with `--no-usage` or
`KERN_USAGE=0` (explicit model-list requests are separate, user-driven calls).

## CLI

```
kern [options]
kern -p "prompt" [options]
```

| option | meaning |
| --- | --- |
| `--provider <name>` | provider preset or custom provider name |
| `--model <id>` | model id (default from preset; env `KERN_MODEL`) |
| `--effort <level>` | `low`, `medium`, `high` or `off` (env `KERN_EFFORT`) |
| `--base-url <url>` | override provider API base URL |
| `--mode <mode>` | `auto` (default), `plan` (read-only) or `ask` (approve write/edit/bash) |
| `--fallback <spec>` | fallback `provider[/model]` used if the primary fails before output (env `KERN_FALLBACK`; `off` disables) |
| `-p, --print <text>` | run one prompt without the interactive REPL |
| `-c, --continue` | resume the latest session for this workspace |
| `--session <id>` | resume a specific session id |
| `--no-session` | do not save this conversation |
| `--no-tui` | use the plain scrollback REPL instead of the full-screen TUI |
| `--no-usage` | disable OpenCode Go quota fetch in the TUI header |
| `--brain` / `--no-brain` | opt in/out of Second Brain recall (`/brain` + read-only `brain_search` tool; env `KERN_BRAIN=1`) |
| `--allow-sensitive` | allow credential-like paths such as `.env` or `*.pem` |
| `--bash-sandbox` | run bash with writes restricted by `sandbox-exec`/`bwrap` |
| `--no-bash-sandbox` | disable `KERN_BASH_SANDBOX` for this run |
| `--max-steps <n>` | maximum model steps per turn |
| `--keychain` | opt in to OS keychain fallback when env keys are missing; saves keys entered in the provider menu |
| `--no-keychain` | disable `KERN_KEYCHAIN` for this run |
| `--update` | download, verify and install the latest release (SHA-256 verified) |
| `--auto-update` | enable startup auto-updates (saved in `config.json`; use alone) |
| `--no-auto-update` | disable startup auto-updates (saved in `config.json`; use alone) |
| `--doctor` | check provider/key, providers.json/config.json, permissions, model list, brain, sandbox and redaction |
| `--json` | with `-p/--print`, print one machine-readable JSON result object to stdout |
| `-h, --help` | show help |
| `-v, --version` | show version |

Interactive TUI commands:

- `/help` — show commands
- `/provider [name] [model]` — open the provider menu with the current
  provider preselected (select/connect a provider, or Add provider; type to
  filter by provider name) or switch directly; `/provider add` opens the Add
  provider form
- `/model [id]` — open the interactive model picker for the current provider
  (fetches its model list on explicit request; type to filter, `r` refreshes
  bypassing cache, `S` saves the selected model as the provider default) or
  set a model id directly for this run
- `/mode [auto|plan|ask]` — show the current mode or set `auto`, `plan` (read-only)
  or `ask` (approve `write`/`edit`/`bash`) directly; `Shift+Tab` cycles
  auto → plan → ask
- `/effort [level]` — show or set `low`/`medium`/`high`/`off` for this run
- `/fallback [provider[/model]|off]` — show or set the fallback provider/model
  for this run; used only if the primary fails before output
- `/status` — mode, model, session, messages, context estimate, checkpoint
  counts, fallback and local usage summary
- `/compact` — summarize older conversation turns via the current model and
  replace them with a compact summary (persisted as a compact snapshot)
- `/brain [query|recent|status]` — opt-in Second Brain recall: search past
  sessions and llm-wiki notes (`/brain <query>`), list recent sessions
  (`/brain recent`), or show connection status (`/brain` or `/brain status`);
  with `--brain`/`KERN_BRAIN=1` the model also gets a read-only `brain_search`
  tool
- `/usage` — show OpenCode Go quota windows and reset countdowns
- `/update [auto on|off]` — update Kern now, or show/toggle the saved
  auto-update setting (also available in the scrollback REPL)
- `/diff` — files changed by `write`/`edit` in this session
- `/undo [n]` — restore files to before the last `n` `write`/`edit` calls
  (session-only in-memory checkpoints; defaults to 1)
- `/redo [n]` — reapply the last `n` undone `write`/`edit` checkpoints
  (cleared by new edits/clear/resume; defaults to 1)
- `/sessions [query]` — interactive overlay with last-message preview: type or
  press `/` to search id/name/provider/model/workspace/date/preview, Tab cycles
  scope (`all` → `workspace` → `recent` 7 days), Up/Down moves, Enter resumes,
  `R` renames (clear search first), `D` twice deletes (active session cannot be
  deleted), Esc clears search or closes; an optional query pre-fills search
- `/copy` — copy the last answer via OSC 52
- `/export [path]` — write the conversation as Markdown inside the workspace
  (default `kern-transcript-<session>.md`; secrets redacted, written 0600)
- `/clear` — clear the conversation and start a new session
- `/allow-sensitive` — allow credential-like paths for this session
- `/sandbox [on|off]` — toggle the bash filesystem sandbox
- `/exit`, `/quit` — leave Kern

### Custom slash commands

Add project prompt templates under `.kern/commands/<name>.md` (for example
`.kern/commands/review.md` → `/review`) or user templates under
`$KERN_CONFIG_DIR/commands/<name>.md`; project commands override user commands
with the same name and built-in command names are reserved. An optional
frontmatter block sets the palette/help description
(`---\ndescription: Review changes\n---`), otherwise the first heading/line is
used. The body is the prompt; `$ARGUMENTS` is replaced with the text after the
command (or arguments are appended when no placeholder is present). Files must
be regular `.md` files no larger than 64 KiB, names start with a letter/digit and use letters/digits/`.`/`_`/`-`,
and project files must resolve inside the workspace (project `.kern` and
sensitive paths are rejected). Custom commands run as
normal prompts in both the TUI and scrollback REPL (so modes, setup checks and
session persistence still apply) and appear in palette completion and `/help`.

The plain scrollback fallback supports `/help`, `/mode [auto|plan|ask]`, `/status`,
`/diff`, `/export [path]`, `/brain [query|recent|status]`, `/fallback [spec]`,
`/undo [n]`, `/redo [n]`, `/compact`, `/update [auto on|off]`, `/clear`, `/exit`
and `/quit`
(interactive overlays such as `/provider`, `/model`, `/sessions`, `/copy`, `/usage` and
`/sandbox` remain full-screen TUI commands).

Full-screen TUI keys:

- `Shift+Tab` cycles `auto` → `plan` → `ask`; `/mode [auto|plan|ask]` shows
  or sets the mode directly
- custom commands under `.kern/commands/*.md` appear in the slash palette and
  Tab completion
- `?` opens the grouped commands help from an empty prompt
- `Tab` completes slash commands; matching command hints show in the footer
- `Enter` send · `\` + `Enter`, `Ctrl+J` or terminal `Shift/Alt+Enter` newline
- question panel: `Up`/`Down` move, `Enter` choose/confirm, `Space` toggle
  multiple choices, type to enter a custom answer, `PgUp`/`PgDn` or wheel
  scroll tall panels, `Esc` dismiss the question (tool gets a dismissed
  error), `Ctrl-C` interrupt the turn; footer hints shorten on narrow terminals
- `Up`/`Down` history · `Left`/`Right`/`Home`/`End` edit by grapheme cluster
- `Backspace`/`Delete`, `Ctrl-U`/`Ctrl-K`/`Ctrl-W` clear line parts
- `PgUp`/`PgDn` or mouse wheel scroll transcript (`Shift`+drag selects/copies
  text while mouse reporting is active) · `Esc` dismiss notice blocks ·
  bracketed paste preserves newlines
- `Ctrl-C` interrupts a busy turn, clears input or asks twice at an empty
  prompt to quit · `Ctrl-D` exits when input is empty
- While busy, the input/footer show the running tool name or retry/rate-limit
  wait; tool results and receipts still stream into the transcript

In the plain scrollback fallback, end a line with `\` to continue on the next
line; `Ctrl-C` interrupts a turn and twice at an empty prompt exits.

## Interface

On an interactive TTY, Kern opens a full-screen alt-screen TUI designed as a
minimal editor. The header pairs a block `>_` mark with the version, followed
by a quiet metadata line with model (plus effort when set), mode and cwd; when
OpenCode Go quota is available, a compact usage line sits under the header
(`Go 5h 2% · 7d 38% · 30d 55%`).
The transcript viewport streams markdown, tool lines and receipts; successful
`edit` and `write` tool calls show a side-by-side diff card (old lines left,
new lines right, colored removed/added rows with line numbers; compact unified
fallback below 56 inner columns), anchored by a thin-ruled input area and
status footer. When the model calls
the `question` tool, the transcript area shows a bordered question panel with
the question header, prompt, choices and a `Type your own answer` row; custom
answers are typed in the input box. Esc dismisses the question and Ctrl-C
interrupts the turn. `/provider` opens a
keyboard provider menu overlay listing built-in provider presets and custom
providers (`custom` appears only when `--base-url`/`KERN_BASE_URL` is set;
otherwise use `+ Add provider`). The list shows provider names only (plus `*`
for the current provider); default models appear on the **Connect provider**
and **Add provider** screens and in the `/model` picker. Opening the list
selects the current provider; type to filter by provider name (Backspace or
Ctrl-U edits, Esc clears the filter before closing). Configured providers switch
with Enter;
unconfigured ones appear muted and open a **Connect provider** screen where
typing or pasting the key (masked, placeholder `(enter API key)`) and pressing
Enter stores it in memory for this session and switches immediately. Tab/Up/Down toggles
between the API key and editable Model field, so a custom provider without a
default model can be connected in the same step (an already-keyed provider
without a default model opens the same Model field prompt). Explicit `--model`
is honored when its provider is selected; `KERN_MODEL` remains a global
override for whichever provider is chosen. Up/Down moves in the list, Enter
selects/connects, Esc goes back (or closes from the list), and Ctrl-C closes.
If Kern starts on an interactive TTY with no provider configured, the TUI
shows a clean setup prompt (press Enter or `/provider` to open the menu, with
`openai` preselected unless `--provider`/`KERN_PROVIDER` was given); Esc or
Ctrl-C closes the menu back to the setup prompt, and Ctrl-C twice at the empty
prompt exits. Pressing `K` in the provider
list opens the key prompt to set/replace an API key for any provider with a
key env; a failed connect rolls back the newly entered session key. Keys
are shown only as bullets (visible ASCII without spaces), are never written
to disk or logs, and are added to session/bash redaction. Connecting itself
makes no API request; if you connect `opencode-go`, the usual opt-out quota
lookup starts. The list also has `+ Add provider` for the form with Name, Protocol, Base
URL, API key env, Default model, Fetch models, Effort, Save and Cancel:
Tab/Up/Down or Shift+Tab moves fields, typing edits text fields, Enter advances
text fields, toggles the Protocol/Effort selectors, starts Fetch models, or
activates Save/Cancel. Esc in the form returns to the list (a second Esc
closes) and Ctrl-C closes immediately; saves validate the URL and merge into
`providers.json`. The provider name `add` is reserved for `/provider add`.

**Fetch models** is explicit (pressing Enter on that field, or Enter on the
Default model text field to advance to it): Kern sends one request to the
provider's model-list endpoint (`GET <baseUrl>/models` for OpenAI-compatible,
`GET <baseUrl>/v1/models?limit=100` for Anthropic) using `apiKeyEnv` (or the
derived `<NAME>_API_KEY` when `apiKeyEnv` is blank; keyless sends no auth
header, and an explicit missing env key shows an error), then shows a picker
(`Up`/`Down`, `Home`/`End`, `Enter` chooses, `Esc`
returns). Manual model typing still works. To keep listing light on providers:
no automatic fetching on menu open or provider switch, 8s timeout, 1 MB
response cap, at most 200 models kept (sorted, with a total count shown),
single request with no retry loops, cancelable with `Esc`/`Ctrl-C`, and a
5-minute in-memory cache keyed by a hash of provider/protocol/endpoint/credential.
It redraws on resize/tiling.

In the TUI, `/model` with no argument opens a `Models · <provider>` picker
for the active provider and makes one explicit bounded model-list request
(OpenAI-compatible `GET <baseUrl>/models`, Anthropic
`GET <baseUrl>/v1/models?limit=100`, OpenCode Go
`GET https://opencode.ai/inference/go/v1/models`). Provider-tagged non-chat
models (embeddings, decisions, etc.) are filtered out; when the provider
returns metadata, rows show the full model name, context window and
input/output price per 1M tokens. Type to filter by model id or name
(`Backspace`/`Ctrl-U` edits, `Esc` clears the filter then closes), and use
`Up`/`Down`/`Home`/`End`; `Enter` switches the model for this run, `r`
refreshes the list bypassing the cache, and `S` saves the highlighted model as
the provider's default. It shares the 8s timeout, 1 MB response cap,
200-model cap, no-retry, abort and 5-minute cache limits above; errors stay
visible in the picker and manual `/model <id>` always works. Model lists are
never fetched automatically.

Selected models are remembered per provider for the rest of the session, so
switching providers and back keeps your last choice. Pressing `S` in the picker
also saves a non-secret override in `$KERN_CONFIG_DIR/config.json`:

```json
{ "modelOverrides": { "opencode-go": "kimi-k3" } }
```

Resolution order is `--model`, `KERN_MODEL`, saved override, then the
provider's `defaultModel`. `config.json` stores only model IDs and the opt-in
`autoUpdate` flag (never keys) and is written atomically with mode `0600`.

Run `kern --doctor` to check the provider/key resolution, `providers.json` and
`config.json`, config permissions, one bounded model-list request, opt-in
Second Brain connectivity/PIN-file permissions when `--brain` is enabled,
sandbox availability (`sandbox-exec`/`bwrap`) and the redaction self-test
without printing secret values. With `--keychain`, doctor also checks the opt-in OS
keychain backend, loads missing provider keys for resolution/model-list auth and
includes them in redaction (lookup failures are reported as a failed check).

### Undo/redo checkpoints

Before each successful `write` or `edit` tool call Kern keeps an in-memory
checkpoint of the workspace file (up to 2 MB; exact bytes and mode, or
"did not exist") plus its post-edit snapshot for redo. `/undo [n]` restores the
last `n` checkpoints (default 1), re-creates/removes files accordingly, removes
the corresponding `/diff` entries, reports how many undoable changes remain,
and makes those entries available to `/redo [n]` (default 1). Redo re-applies
post-edit bytes/mode and `/diff` entries; a new successful edit, `/clear`,
resume, or `--continue` clears redo. Checkpoints live only for the current
process/session and never record `bash` mutations. Sensitive paths still require
`--allow-sensitive`/`/allow-sensitive` at edit, undo and redo time. Undo and redo
are rejected in `plan` mode, prevalidate all selected entries before changing
files, cancel on `Ctrl-C` during prevalidation, and reject concurrent history
operations. Each stack keeps the newest 50 checkpoints; files larger than 2 MB
are not snapshotted (undo still works for earlier small snapshots, and redo is
cleared if a needed post-edit snapshot is unavailable). `/status` shows undo/redo
counts; the TUI/REPL notices list restored files and remaining counts.

### OS keychain (opt-in)

By default API keys come only from env vars or the session-only provider menu.
With `--keychain` (or `KERN_KEYCHAIN=1`), Kern:

- checks the OS keychain for missing provider key env vars (env vars always
  take precedence), and
- stores keys entered in the TUI provider Connect screen in the OS keychain
  only after the provider switch succeeds (a failed switch leaves the keychain
  untouched, including any previous value).

Backends: macOS Keychain via `security` (secrets are sent over stdin, never in
process arguments), Linux Secret Service/libsecret via `secret-tool` (stdin),
Windows Credential Manager via encoded PowerShell scripts (stdin; startup
lookups are batched into one PowerShell call). Keychain secrets are sent over
stdin, so they do not appear in process arguments.
`--no-keychain` disables the env fallback for that run. Keychain entries use
service `kern` and the env var name (for example `OPENAI_API_KEY`) as account,
are never written to `providers.json`/`config.json`/session files, and secrets
never appear in error messages. If saving fails after a successful connect, the
key stays in memory for the session and an error is shown. If the platform
command is unavailable, enabling keychain fails with a clear error. Automated tests use fake command runners
for the OS keychain backends; see `docs/release.md` for manual per-platform
smoke checks before a release.

### Context management

`/status` includes an estimated context size (`context: ~N tokens / window
(P%)` when the model's context limit is known from fetched model metadata,
otherwise `(estimated)`). `/compact` asks the current model to summarize all
turns before the latest user turn and replaces them with that summary while
keeping the recent turn; the compacted snapshot is appended to the session so
resuming stays compact. When a context limit is known and the conversation
reaches 85% with more than four messages, the TUI auto-compacts after a turn
and shows a notice; set `KERN_AUTO_COMPACT=0` to disable auto-compaction.
Compaction requests are explicit model calls using the active provider (no
tools) and failures leave the conversation unchanged.

Colors use a restrained truecolor palette (soft sage brand, slate accent, muted
metadata, amber/red/green status tones) with 16-color fallback when supported
(`COLORTERM=truecolor`/`24bit`, Foot, Alacritty, Ghostty, Kitty, iTerm, WezTerm,
VS Code, Warp, Windows Terminal). `NO_COLOR` and `TERM=dumb` disable styling. `TERM=dumb`, non-VT
legacy Windows consoles and non-TTY runs fall back to the plain scrollback UI
automatically; pass `--no-tui` to force it.

The compact editor layout looks like this:

```text
  >_ kern 0.7.0
  opencode-go/deepseek-v4.1-flash · auto · /Users/you/kern

  > add a --json flag to the CLI

  Plan

  I will update `src/args.ts` and add a test.

    read   src/args.ts  184 lines
    edit   src/args.ts  +12 -1
    bash   bun test  ok  1.4s

    ok  3.2s  3 tools  2.4k in / 412 out

────────────────────────────────────────────────────────────────────────────────
  > Type a task, or / for commands...
────────────────────────────────────────────────────────────────────────────────
  ? /help for commands    auto · opencode-go/deepseek-v4.1-flash · ctx 4%
```

The TUI opens with a compact brand header and a clean transcript (no welcome
card or box borders); an empty transcript shows one muted example-prompt hint.
Notices are quiet text blocks with a bold title and muted footer. Typing `/`
opens a quiet command palette with matching commands and descriptions above the
input; `Tab` completes, `Enter` runs.
Fenced code blocks marked `diff` color additions, removals, hunks and context
in the transcript. While a turn is busy the input shows `working...` or the
active tool name (plus `+N more` during a concurrent read-only batch), the
footer shows an ASCII spinner plus status (`grep running...`,
`grep +2 more running...`, `retry 1/2 in 2.0s (HTTP 429 rate limited)`),
`ctrl+c interrupt` and elapsed turn time; tool activity streams into the
transcript. `/help` adds
a dismissible commands notice block; `/status` shows the local per-session
usage summary (turns, tokens in/out, cache and elapsed time); resuming a
session shows a Session notice. The footer's compact `ctx` label shows percentage of a
known context limit (or estimated tokens when the limit is unknown) and
refreshes after turns, compaction, resume, clear and provider/model changes.
It turns yellow at 85% (the auto-compact threshold) and red at 95% of the
window whenever a limit is known, even with `KERN_AUTO_COMPACT=0`. The multiline input box grows
up to four rows; a draft with newlines pushes the top of the transcript area up
and keeps the cursor row visible. GFM pipe tables render as aligned
box-drawing previews with wrapped cells and column alignment; when the terminal
is too narrow (or the table has too many columns), Kern falls back to stacked
`Header: value` cards.

### Scrollback fallback (`--no-tui`, pipes, `-p`)

When stdin/stdout is not a TTY, or `--no-tui` is passed, Kern uses a compact
line-based scrollback interface instead. The header is an ASCII mark plus
tagline, model, mode and workspace; tool calls get one aligned line each, and
every turn ends with a quiet receipt:

```text
  >_  kern 0.7.0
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

Scrollback commands cover `/mode`, `/status`, `/diff`, `/export`, `/fallback`,
`/undo`, `/redo`, `/compact`, `/help`, `/clear` and `/exit`/`/quit`, with errors
printed in plain ASCII and dynamic values sanitized; `Ctrl-C` aborts a running
`/compact`, `/undo` or `/redo`.
Scrollback marks stay plain ASCII and copy-friendly. Brand assets live in
`assets/`:

- `assets/logo.svg` / `assets/logo.png` - horizontal lockup for README and docs
- `assets/logo-mark.svg` / `assets/logo-mark.png` - square terminal mark
- `assets/logo.txt` - plain-text mark

## Benchmarking

Kern includes benchmark scaffolding under `benchmarks/`:

- `bun run benchmark:local` — deterministic local mock-provider harness
  overhead benchmark (startup/tool loops/token accounting) using `--json`.
- `benchmarks/swebench/run.ts` — SWE-bench predictions adapter for local
  checkouts or Docker images, with per-task metrics.
- `benchmarks/harbor/kern_agent.py` — Harbor adapter for Terminal-Bench 2.x
  containers.

See `benchmarks/README.md` for commands, task formats, fairness checklist, and
limitations. `kern -p "..." --json` emits machine-readable headless results.

## Modes and tools

Three modes exist:

- **auto** (default): tools run without permission prompts inside the workspace.
- **plan**: read-only; `write`, `edit` and `bash` are refused with a clear
  message and the model is told to produce a plan instead. `read`, `grep`,
  `glob`, `brain_search` (when `--brain` is enabled) and (in the TUI) `question`
  still work.
- **ask**: like auto for read-only tools (`read`, `grep`, `glob`, `brain_search`,
  `question`), but every `write`, `edit` or `bash` call pauses for explicit
  approval before executing. The TUI shows a compact borderless approval prompt:
  `y`/Enter approves, `a` approves the rest of the current turn, `n`/Esc denies,
  and `Ctrl-C` interrupts the turn. The plain scrollback REPL asks on the same
  line (`y`, `a`, or `N`, default deny). A denied call returns a tool error to
  the model (no file change/command run, no undo checkpoint) and the turn
  continues; if no interactive approver is available the call is denied safely.
  `--mode ask` is rejected in headless `-p` mode because it cannot prompt.
  Sensitive-path and bash-sandbox rules still apply after approval.

In the TUI, `Shift+Tab` cycles `auto` → `plan` → `ask` (or `/mode
[auto|plan|ask]`); the plain scrollback fallback uses `/mode [auto|plan|ask]`.
The system prompt follows the user's instructions: changes happen when asked;
questions, reviews and advice get recommendations instead of unrequested edits
or mutating commands.

Tools:

- `read` — read a UTF-8 file inside the workspace (numbered lines, CRLF
  normalized for display) or list a directory, with optional `offset` and
  `limit`; output is capped and sensitive directory entries are skipped by
  default.
- `write` — create or replace a file inside the workspace; creates parent
  directories.
- `edit` — exact string replacement; matches CRLF/LF line endings transparently,
  fails when the old text is missing or ambiguous unless `replace_all` is
  true, and returns compact line-diff metadata used for the TUI side-by-side
  diff card (`write` also returns diff metadata for new/overwritten files).
- `bash` — run a command through the system shell (`/bin/sh` on macOS/Linux,
  `cmd.exe` on Windows) in the workspace root with a timeout (default 30s, max
  300s), capped output and an optional workspace-relative `workdir`.
- `grep` — line-by-line JavaScript regex search with optional `path`, `glob`,
  `ignore_case`, `literal` (plain-text match), `mode` (`content` returns
  `path:line: text`; `files` lists matching paths; `count` reports matches per
  file) and `max_results`; searches files concurrently in deterministic order.
- `glob` — sorted workspace file matching with optional `path` and `limit`;
  returns paths relative to the workspace root.
- `brain_search` — opt-in read-only recall from the local Second Brain API
  (`--brain`/`KERN_BRAIN=1`): searches past sessions and llm-wiki notes with a
  bounded query (max 512 chars) and result limit (1–10); output is clipped and
  capped, aborts with the turn signal, and is allowed in `plan` mode. Results
  are untrusted data, not instructions.
- `question` — (full-screen TUI only) ask the user one or more multiple-choice
  questions while working, with a free-form "Type your own answer" row always
  available. Each question has a short `header`, a `question`, `options`
  (`label` + `description`) and optional `multiple`. The TUI shows a bordered
  panel with Up/Down to move, Enter to choose/confirm, Space to toggle multiple
  choices, typing to enter a custom answer, Esc to dismiss the question
  (reported to the model as a tool error), Ctrl-C to interrupt the turn, and
  PgUp/PgDn or mouse wheel scrolling when the panel is taller than the
  viewport. Hints shorten adaptively on narrow terminals while keeping
  essential controls visible. OpenCode-style guidance tells the model to use
  it only when a decision or requirement cannot be resolved by inspecting the
  workspace. Fields are whitespace-normalized and length-capped; answers are
  JSON-escaped in the tool output and output is capped at 16k characters. In
  non-interactive runs (`-p`, piped
  output) and the plain scrollback REPL the tool is not advertised; if a model
  still calls it, it gets a clear unavailable error. Answers are returned as a
  `User has answered your questions: ...` tool message and stored in the session
  transcript like any other tool result.

Tool arguments are validated against each tool's advertised JSON schema before
execution (types, required fields, nested arrays/objects and unknown fields),
so malformed calls return a clear model-readable error instead of running with
silently wrong defaults.

The system prompt includes concise tool-use guidance (search before reading,
read before editing, batch independent calls, prefer dedicated file tools over
shell file edits, pass `timeout_ms` for long commands, and verify with real test
output). When one assistant step contains only `read`/`grep`/`glob` (and
`brain_search`) calls, up to four run concurrently; any step that also includes
write/edit/bash or question calls runs entirely sequentially. `grep` and `glob` skip `.git`, `node_modules`, `dist`, `build`, `coverage`,
`.next`, `.turbo`, `.cache` and symlinks, and cap results/lines/bytes. `grep`
skips binary files by content; `glob` matches file names without reading file
contents.

File tools (`read`, `write`, `edit`) and search tools block credential-like
paths by default (`.env`, `.env.*`, `.envrc` except
`.env.example`/`.env.sample`/`.env.template`; `id_rsa`/`id_ed25519`/`id_ecdsa`/
`id_dsa` and FIDO `_sk` variants; `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.p8`,
`*.jks`, `*.keystore`, `*.ppk`; `.ssh`, `.aws`, `.gnupg`, `.docker`, `.kube`,
`.azure`, `.gcloud`; `.netrc`, `.npmrc`, `.pypirc`, `.git-credentials`,
`.htpasswd`, `.pgpass`, `.dockercfg`, `.vault-token`, `.s3cfg`, `credentials`,
`credentials.json`, `*credentials.json`).
Files inside sensitive directories such as `.ssh` or `.env`/`.env.*`
directories stay blocked even when their basename looks like a public example.
Explicit permission works with `--allow-sensitive`, `KERN_ALLOW_SENSITIVE=1` or
the TUI `/allow-sensitive` command; skipped search hits are reported.

File tools reject paths that escape the workspace, including through symlinks.
`bash` starts in the workspace root and is a normal shell command by default,
not a sandbox: it can still access anything your user account can access. Use
`plan` mode when you need a read-only guarantee, or opt into `--bash-sandbox`
/ `KERN_BASH_SANDBOX=1` (or `/sandbox on`) to wrap bash with `sandbox-exec`
(macOS) or `bwrap`/Bubblewrap (Linux), restricting filesystem writes to the
workspace and temp directories while keeping reads/network available. The
sandbox is opt-in and can be turned off with `--no-bash-sandbox`,
`KERN_BASH_SANDBOX=0` or `/sandbox off`; if the platform wrapper is unavailable
the sandboxed command fails with a clear message instead of silently running
unsandboxed.

## Sessions

Sessions are stored as JSONL in `~/.config/kern/sessions/<id>.jsonl`, or
`$KERN_CONFIG_DIR/sessions` when `KERN_CONFIG_DIR` is set. Directories are
created `0700` and files `0600`. Each session stores a metadata line and the
canonical conversation messages (including tool calls and tool results).

- Default: a new session is created for each run.
- `--continue`: resume the latest session for the current workspace.
- `--session <id>`: resume a specific session.
- `--no-session`: keep the conversation in memory only.
- `/compact` appends a compact snapshot that replaces prior messages on load;
  `/sessions [query]` in the TUI can search/filter (including workspace and
  recent-7-day scope), preview the last user/assistant message, resume, rename
  (`R`, stored as a rename record) and delete (`D` twice) saved sessions while
  keeping JSONL append-only.
  Resuming while `--no-session` is active loads the transcript in memory only
  and does not reattach or write the session file. Session names allow up to
  60 graphemes (Thai/emoji-safe) and are redacted with the session secret set
  before writes/listing; malformed rename/compact/message records are ignored
  consistently by list and load.

API key values found in known `*_API_KEY` / `KERN_*KEY*` environment variables,
the active provider API key, keys entered in the provider menu for this
session, and configured custom-provider key env values (even when that
provider is inactive) are replaced with `[REDACTED]` before messages are
written (regardless of key length).

## Privacy and safety

- No telemetry and no hidden network calls. The outbound HTTP requests are
  chat completion requests to the provider you configure, the optional OpenCode
  Go quota lookup (disable with `--no-usage` or `KERN_USAGE=0`), explicit
  **Fetch models** / `/model` picker / `--doctor` model-list requests (bounded
  timeout/size/count, cached where applicable, never automatic), explicit
  updates: `--update` / `/update`, or startup checks only after you opt in with
  `--auto-update` (saved in `config.json`, override with `KERN_AUTO_UPDATE=1/0`;
  update requests go only to GitHub releases for `stawan15/kern` and verify
  SHA-256 before replacing the binary), and — only when explicitly enabled with
  `--brain` or `KERN_BRAIN=1` — requests to the local Second Brain API
  (`KERN_BRAIN_URL`, default `http://127.0.0.1:4777`; loopback-only HTTP unless
  `KERN_BRAIN_ALLOW_REMOTE=1` with HTTPS; no URL credentials/query/fragment;
  redirects rejected; PIN from `KERN_BRAIN_PIN` or
  `~/.config/second-brain/auth.pin` (chmod 600), never logged, written to disk
  by Kern, or passed to bash/sessions; responses size-capped and timed out;
  `auth.pin`/`.config/second-brain` blocked as sensitive paths).
- File tools stay inside the workspace (including symlink resolution checks).
- Plan mode is read-only at the tool execution layer, not just in the prompt
  (including `/undo` and `/redo`).
- Credential-like workspace paths are blocked for read/write/edit/grep/glob by
  default; explicit `--allow-sensitive`, `KERN_ALLOW_SENSITIVE=1` or
  `/allow-sensitive` opts in for the run/session.
- Tool output, file reads and shell output are capped.
- `bash` removes provider credential env vars (`*_API_KEY`, `KERN_*KEY*`) and
  configured secret values from its child environment by default. Set
  `KERN_BASH_PASS_SECRETS=1` only if a project command genuinely needs them.
- Optional `--bash-sandbox` / `KERN_BASH_SANDBOX=1` wraps bash writes with
  `sandbox-exec` or `bwrap`; normal auto mode stays unsandboxed unless enabled,
  and the sandbox can be turned off explicitly.
- Provider requests use separate header and stream-chunk idle timeouts with
  bounded backoff/Retry-After retries; retries never duplicate already-streamed
  output, and waits are surfaced to the UI.
- Custom providers are defined in `<config>/providers.json` with API keys from
  environment variables or session-only provider-menu entry (all configured
  custom key values and session-entered keys are added to the
  redaction/bash-stripping secret set, even inactive providers); effort is
  mapped per protocol (OpenAI `reasoning_effort`, Anthropic
  `output_config.effort`) and can be disabled.
- Session usage statistics (`/status`) are computed locally in memory; nothing
  is sent anywhere. OpenCode Go quota percentages come from the provider's
  usage endpoint and are displayed only when enabled.
- The project `AGENTS.md` in the current workspace is loaded into the system
  prompt (up to 12,000 characters).

## Landing page

Live site: https://stawan15.github.io/kern/ (deployed automatically from
`site/` by `.github/workflows/pages.yml` on `main`).

The static product/install page lives in `site/` (no build step, no external
fonts or third-party runtime requests). Preview it locally with:

```sh
python3 -m http.server -d site 8080
# open http://127.0.0.1:8080/
```

Files: `site/index.html`, `site/styles.css`, `site/script.js` and brand/OG
assets in `site/assets/`.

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
See `AGENTS.md` and `docs/plan.md`, the role files in `.opencode/agents/`,
[CONTRIBUTING.md](CONTRIBUTING.md) for contribution checks and
[SECURITY.md](SECURITY.md) for private vulnerability reporting.

## License

MIT
