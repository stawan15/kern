# Changelog

All notable changes to Kern are documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [0.7.0] - 2026-12-30

Kern 0.7.0 adds first-class Omarchy Linux integration and packaging.

### Added

- Omarchy Linux support: detect `OMARCHY_PATH` / `/usr/share/omarchy` /
  `/usr/bin/omarchy`, load shared `~/.agents/AGENTS.md` global instructions and
  list `~/.agents/skills/<name>/SKILL.md` skills in the system prompt with an
  Omarchy environment line (read-only, no network). The one-command installer
  adds an Omarchy TUI launcher via `omarchy tui install`
  (`KERN_OMARCHY_LAUNCHER=auto|0|1`, case/whitespace normalized, Linux-gated
  install-path fallback detection), and `scripts/omarchy-pkg.sh` generates an Omarchy/Arch
  `PKGBUILD` + `.omarchy/package.json` (x86_64/aarch64 release binaries, license,
  icon, `xdg-terminal-exec` desktop entry) from release checksums or a local
  `KERN_SHA256SUMS` file for local `makepkg -si` or `omarchy-pkgs` submission.
  Truecolor detection covers Foot, Alacritty, Kitty and Ghostty; Omarchy's Foot
  Shift+Return CSI-u config is parsed as newline.

### Validation notes

- Automated tests cover Omarchy detection/env/path fallbacks, shared
  instruction capping and missing-file handling, skill discovery cap/ordering
  and non-file SKILL.md filtering, plan/ask-mode skill hints, CLI system-prompt
  injection, installer launcher modes/normalization/failure hint, package
  generator hashes/PKGBUILD syntax/custom repo/local sums/invalid repo
  rejection, and truecolor terminal detection (548 tests / 7065 expects).
- QA smoke covered Linux installer launcher (`omarchy tui install Kern <path>
  tile utilities-terminal`), opt-out/forced/unknown/mixed-case launcher modes,
  Darwin skip/force, package generator PKGBUILD + metadata validation, and CLI
  Omarchy shared instructions/skills injection with a mock provider; real
  Linux/Omarchy/makepkg execution remains a platform smoke item for release
  notes since this environment is macOS.
- Release checklist (`docs/release.md` §5): after publishing, verify the
  compiled v0.7.0 binary reports up to date via `kern --update` and that a
  prior compiled binary installs v0.7.0 with SHA-256 verification; generate the
  Omarchy recipe with `./scripts/omarchy-pkg.sh v0.7.0 packaging/omarchy/kern`.

## [0.6.0] - 2026-12-30

Kern 0.6.0 adds workflow and reliability upgrades: searchable providers, sessions and custom slash commands, provider fallback, undo/redo history, and an approval-based ask mode.

### Added

- Provider fallback: `--fallback <provider[/model]>` / `KERN_FALLBACK` /
  `/fallback [spec|off]`. Failover happens only when the primary fails before
  streaming text or tool calls (after normal retries; an empty primary
  response also triggers failover), uses the fallback for the rest of that turn
  without duplicate output/tool calls, and reports both reasons if the fallback
  also fails. Selecting a model/provider that matches the configured fallback
  clears it. Fallback keys join redaction; TUI/REPL notices and `/status`
  surface fallback use/configuration.
- Ask mode: `--mode ask`, `/mode ask` and `Shift+Tab` cycling
  `auto → plan → ask`. Read-only tools run directly; `write`/`edit`/`bash`
  require approval via a compact borderless TUI approval overlay
  (`y`/Enter approve, `a` approve rest of turn, `n`/Esc deny, `Ctrl-C`
  interrupt) with adaptive narrow-terminal hints, a plain-ASCII REPL line
  prompt (`y`/`a`/`N`), or safe denial when no interactive approver is
  attached. Denied calls return a tool error with no file change/checkpoint;
  headless `--mode ask` is rejected. Sensitive-path/sandbox rules still apply
  after approval.
- `/redo [n]` with post-edit snapshots and redo stack, `/status` checkpoint
  counts, and `/undo` notices that mention available redo. New successful
  edits (even when no undo snapshot is available), `/clear`, resume or load
  clear redo; undo/redo bound snapshot reads, prevalidate sensitive paths and
  are rejected in plan mode.
- Custom slash commands from project `.kern/commands/*.md` and user
  `<config>/commands/*.md` prompt templates (optional `description:`
  frontmatter, `$ARGUMENTS` substitution/append, project overrides user,
  built-in names reserved, regular files capped at 64 KiB, symlink/sensitive
  path checks). Commands appear in the slash palette, Tab completion and help,
  and run as normal prompts in TUI and scrollback REPL.
- Session search and preview in `/sessions`: last-message preview, type-to-
  search across id/name/provider/model/workspace/date/preview, `/sessions
  <query>` prefill, and Tab scope filter (`all` → `workspace` → recent 7 days).

### Changed

- `/provider` opens with the active provider preselected and supports
  type-to-filter by provider name (lowercase typing filters, `K` opens the key
  prompt, Backspace/Ctrl-U edit, Esc clears filter before closing).
- `/sessions` uses `R` rename and `D` delete so typed search queries starting
  with r/d work character by character; previews render directly under the
  selected row and anchor scrolling on short viewports.

### Validation notes

- Automated tests cover fallback parsing/resolution/config/runtime/agent
  failover and both-failure diagnostics, empty/partial streams, target-switch
  fallback clearing and session redaction; undo/redo snapshots, large files,
  sensitive toggles and cancellation; ask-mode gates, denied/approved calls,
  approval prompt/host keys/render widths, TUI/REPL commands and headless
  rejection; provider filter, custom command loading/security/expansion,
  session preview/search/scope and existing TUI/diff behavior
  (537 tests / 6966 expects).
- Manual QA/PTY smoke covered provider filter/narrow rows, custom commands,
  session search/scope/previews; ask-mode TUI approval approve/deny/all/Ctrl-C,
  40-column hint, terminal restore and REPL line approval (y/N/all/ASCII);
  `/undo`/`/redo` and `/status`; fallback failover, empty primary response,
  multiline diagnostics, startup fallback key redaction; and clean exits.
- Release checklist (`docs/release.md` §5): after publishing, verify the
  compiled v0.6.0 binary reports up to date via `kern --update` and that a
  prior compiled binary installs v0.6.0 with SHA-256 verification.

## [0.5.2] - 2026-12-30

Kern 0.5.2 cleans up the minimal provider list by dropping the default model column.

### Changed

- Provider menu rows now show provider names only (with the `*` current
  provider marker); the default model column is removed for a cleaner,
  narrower list. Default models remain visible on the Connect provider and
  Add provider screens and in the `/model` picker.

### Validation notes

- Automated tests cover names-only provider rows (default model strings
  absent), availability/selection styling in color, narrow-width marker
  preservation, provider presets/navigation and existing TUI/diff behavior
  (489 tests / 6428 expects).
- Manual PTY smoke checks cover borderless provider list without model names,
  selection movement, `--provider anthropic` preselection, Connect provider
  screen showing the default model, current-provider `*` marker, and clean
  exit.
- Release checklist (`docs/release.md` §5): after publishing, verify the
  compiled v0.5.2 binary reports up to date via `kern --update` and that a
  prior compiled binary installs v0.5.2 with SHA-256 verification.

## [0.5.1] - 2026-12-30

Kern 0.5.1 simplifies first-run provider setup and cleans up the minimal provider list.

### Changed

- Cleaner first-run setup: the TUI no longer auto-opens the full provider
  menu. It shows a single muted setup hint and placeholder; pressing Enter or
  `/provider` opens a borderless minimal provider list (providers first,
  aligned name/model columns, no repeated `(enter API key)` text, `+ Add
  provider` last). Esc or Ctrl-C closes the menu back to the setup prompt;
  typed prompts before connecting show a concise error instead of opening the
  menu. `--provider`/`KERN_PROVIDER` preselection is honored, direct
  `/provider <name>` switches clear setup mode, and long provider names are
  truncated safely with the current marker preserved.

### Validation notes

- Automated tests cover setup provider preselection/fallback, borderless list
  layout/name truncation, setup prompt/messages, provider commands and
  existing TUI/diff behavior (488 tests / 6415 expects).
- Manual PTY smoke checks cover clean no-provider startup, Enter/Esc/Ctrl-C
  setup list behavior, `/provider` opening, `--provider` preselection,
  keyless `/provider ollama` clearing setup mode, and clean exit.
- Release checklist (`docs/release.md` §5): after publishing, verify the
  compiled v0.5.1 binary reports up to date via `kern --update` and that a
  prior compiled binary installs v0.5.1 with SHA-256 verification.

## [0.5.0] - 2026-12-29

Kern 0.5.0 returns to a single minimal-editor TUI and removes themes.

### Removed

- Removed the theme system entirely: no `auto`/`pink-night`/`sky-day` themes,
  no `/theme` or `--theme` option, no theme selection, no system appearance
  probing (`KERN_SYSTEM_THEME`), and no pixel-cat hero/theme layout. Existing
  `config.json` files with a legacy top-level `theme` key are accepted, ignored
  and dropped on the next save. Kern returns to the single minimal-editor TUI
  (compact `>_` header, thin hairline rules, sage/slate palette). Side-by-side
  edit/write diff cards remain available in the minimal layout with unified
  narrow fallback.

### Validation notes

- Automated tests cover minimal TUI layout/keys, side-by-side and unified diff
  rendering, legacy `config.json` theme-key compatibility, unknown option/command
  rejection, and CLI/REPL flows (485 tests / 6376 expects).
- Manual PTY smoke checks cover the minimal compact header, sage/slate palette,
  absence of theme/hero chrome, and legacy config startup.
- Release checklist (`docs/release.md` §5): after publishing, verify the
  compiled v0.5.0 binary reports up to date via `kern --update` and that a
  prior compiled binary installs v0.5.0 with SHA-256 verification.

## [0.4.0] - 2026-12-29

Kern 0.4.0 adds a system-following default theme and hardens local appearance probing.

### Added

- System-following default theme: `auto` (new default) detects OS dark/light
  appearance locally (macOS `/usr/bin/defaults`, Windows registry via
  `System32/reg.exe`, GNOME `gsettings` with a NixOS path and sanitized-`PATH`
  fallback, and a `COLORFGBG` 0-15 fallback; `KERN_SYSTEM_THEME=dark|light` override) and
  resolves to `pink-night` for dark or `sky-day` for light. Probes use a
  minimal sanitized environment (no provider/secret env vars), `windowsHide`,
  are skipped for headless and uncolored unattended runs, and make no network
  calls. `/theme auto` persists the choice, `--theme auto` overrides one run,
  and auto re-resolves via a debounced check on terminal resize; saved
  preferences stay compatible and explicit themes never auto-switch.

### Validation notes

- Automated tests cover platform output parsers, sanitized probe env,
  gsettings path resolution, startup probe-skip logic, runtime theme hooks,
  save-failure sync, debounced resize scheduler/latest-choice handling, and
  CLI/REPL/TUI theme commands.
- Manual PTY smoke checks cover `KERN_SYSTEM_THEME=dark|light` auto resolution
  (pink-night/sky-day backgrounds and labels), `/theme auto` persistence and
  restart resolution.
- Release checklist (`docs/release.md` §5): after publishing, verify the
  compiled v0.4.0 binary reports up to date via `kern --update` and that a
  prior compiled binary installs v0.4.0 with SHA-256 verification.

## [0.3.2] - 2026-12-29

Kern 0.3.2 replaces the hero mascot with a pixel cat and makes the KERN/HARNESS wordmark readable.

### Changed

- Replaced the hero whale with a symmetric orange pixel cat (cream belly, pink
  nose, dark eyes) and switched the wordmark to a bold 7x9 pixel font for
  readable `KERN` / `HARNESS` lettering. In truecolor sakura themes the full
  wordmark shows at width >=79 cols and transcript rows >=16; medium cat +
  `KERN` shows at width >=55 and rows >=13; narrower/shorter terminals,
  16-color/plain output and `minimal` use the clean compact header.

### Validation notes

- Automated tests cover glyph/cat geometry and symmetry, exact width/row
  breakpoints, pixel-art fallbacks, `paintLine` background continuity, and
  unknown/non-finite context labels. Manual PTY smoke checks cover truecolor
  `pink-night` cat/KERN/HARNESS rendering and `/theme sky-day` persistence.
- Release checklist (`docs/release.md` §5): after publishing, verify the
  compiled v0.3.2 binary reports up to date via `kern --update` and that a
  prior compiled binary installs v0.3.2 with SHA-256 verification.

## [0.3.1] - 2026-12-29

Kern 0.3.1 fixes the sakura TUI hero pixel art and context bar edge cases.

### Fixed

- Redrew the sakura TUI hero with square-pixel half-block art: crisp 5x7
  `KERN`/`HARNESS` block lettering and a blue pixel whale with a white belly
  and dark eye, themed gradient lettering, and corrected stacked layout so
  the full wordmark only renders when width (>=69 cols) and transcript rows
  (>=14) fit; pixel art degrades to a clean compact text header in 16-color,
  plain, minimal, narrow or short terminals.
- Context row no longer renders a misleading empty gray bar when the model
  context limit is unknown, shows `Context: ... · estimated` instead of
  duplicating the footer label, uses the theme border tone for unfilled bar
  cells, and guards non-finite/zero limits against `NaN`/`Infinity` output.
- Added hero boundary/fallback/paintLine and unknown/non-finite context tests.

### Validation notes

- Automated tests cover pixel-art breakpoints and fallbacks, `paintLine`
  background continuity, and unknown/non-finite context labels; manual PTY
  smoke checks cover sakura theme rendering/persistence (`docs/release.md` §4).
- Release checklist (`docs/release.md` §5): after publishing, verify the
  compiled v0.3.1 binary reports up to date via `kern --update` and that a
  prior compiled binary installs v0.3.1 with SHA-256 verification.

## [0.3.0] - 2026-12-29

Kern 0.3.0 is the sakura TUI and side-by-side diff release.

### Added

- Sakura TUI themes and hero: new default `pink-night` theme (plus `sky-day`
  light and the original sage `minimal` theme). `/theme [name]` switches live
  and saves the non-secret `theme` in `config.json`; `--theme <name>` overrides
  for that run only. The sakura layouts render a responsive pixel whale and
  `KERN HARNESS` block banner, rounded input box, themed context progress bar,
  footer metadata (model, effort, cache and context), and busy thinking line.
- Side-by-side edit/write diffs in the TUI: successful `edit` and `write` tool
  calls attach compact line-diff metadata that renders as left/right columns
  with colored removed/added rows, line numbers, context and truncated-gap
  markers; narrow terminals fall back to unified diff lines.

### Validation notes

- Automated tests cover theme parsing/switching/persistence, sakura frame
  layout and narrow/short sizes, sanitized diff rendering, side-by-side and
  unified diff layouts, and CRLF/line-ending behavior. Manual release smoke
  checks cover truecolor background rendering in a real PTY and live `/theme`
  switching/persistence.
- Release checklist (`docs/release.md` §5): after publishing, verify the
  compiled v0.3.0 binary reports up to date via `kern --update` and that a
  prior compiled binary installs v0.3.0 with SHA-256 verification; source runs
  report that self-update requires the compiled binary.

## [0.2.0] - 2026-12-29

Kern 0.2.0 is the minimal-editor, updater, Second Brain and harness-efficiency
release.

### Added

- Harness efficiency upgrades: `grep` adds `mode: "files"` (matching paths) and
  `mode: "count"` (matches per file) for lighter discovery, and scans files in
  bounded concurrent batches with deterministic ordering; `read` normalizes
  CRLF for display and `edit` matches CRLF/LF files transparently (preserving
  the file's line endings); tool guidance points to the fast grep modes.
- Opt-in Second Brain recall: `--brain` / `KERN_BRAIN=1` enables a loopback-safe
  client (`src/brain.ts`) with PIN/cookie handling (PIN redacted and stripped
  from bash), `/brain [query|recent|status]` in the TUI and scrollback REPL, a
  read-only `brain_search` tool allowed in plan mode, and `--doctor`
  connectivity/PIN-permission checks.
- Self-update support for compiled binaries: `kern --update` and
  `/update` resolve the latest GitHub release, verify `SHA256SUMS`, smoke-test
  the staged binary and atomically replace the executable; opt-in startup
  auto-updates (`kern --auto-update`, `/update auto on|off`, `KERN_AUTO_UPDATE=1/0`)
  install newer releases and re-exec the new binary. Update requests go only to
  GitHub releases for `stawan15/kern`; source runs and Windows skip self-update.
- Expanded default sensitive-path blocking: `.git-credentials`, `.htpasswd`,
  `.envrc`, `.pgpass`, `.dockercfg`, `.vault-token`, `.s3cfg`,
  `credentials.json`/`*credentials.json`, `.docker`/`.kube`/`.azure`/`.gcloud`
  directories, OpenSSH FIDO (`*_sk`) keys and
  `*.p8`/`*.jks`/`*.keystore`/`*.ppk` private-key files.
- Independent read-only tool calls (`read`/`grep`/`glob`) in one assistant step
  execute concurrently (up to four at a time) while preserving call/result
  order; mixed steps with write/edit/bash/question remain fully sequential.
- TUI experience polish: compact context-usage label in the footer, elapsed
  time for busy turns, and
  diff-colored fenced code blocks in the transcript, warning tones on the
  context label near the limit, and a `+N more` active-tool footer summary
  during concurrent read-only batches.
- `/export [path]` command (TUI and plain scrollback): writes a redacted
  Markdown transcript inside the workspace (default
  `kern-transcript-<session>.md`, written 0600, workspace/sensitive-path
  checks enforced).
- Tool harness upgrades: JSON-schema argument validation before execution
  (types, required fields, nested arrays/objects, unknown keys), `read` now
  lists directories with sorting/paging/sensitive-entry skipping, `bash`
  supports workspace-confined `workdir` (including sandboxed runs), and `grep`
  supports `literal: true` plain-text matching.
- GitHub Pages deployment workflow (`.github/workflows/pages.yml`) publishing
  `site/` at https://stawan15.github.io/kern/ with canonical/OG URLs updated.
- Static product landing page under `site/`: minimal paper-and-ink editorial
  design with generous whitespace, hairline rules and a single quiet sage
  accent; terminal-first hero copy with copy-install action and three-step
  quick start, compact editorial feature/workflow/benchmark sections, install
  code cards with safe copy buttons, responsive and accessibility safeguards,
  self-contained assets and a refreshed minimal Open Graph image; no build
  step or third-party requests.
- Easy installer script `scripts/install.sh` for macOS/Linux: detects OS and
  architecture, validates versions, resolves the latest or requested release
  tag, downloads the asset plus `SHA256SUMS` via authenticated `gh` with a
  `curl` fallback using a private temporary directory, verifies SHA-256,
  smoke-tests the staged binary against the requested version before atomically
  replacing `~/.local/bin/kern` (override `KERN_INSTALL_DIR`), and prints a
  PATH hint when needed. Offline POSIX-only tests (skipped on Windows CI) cover
  gh/curl paths, latest resolution, fallback, checksum mismatch, smoke-test
  failures preserving an existing install, version normalization and invalid
  platforms.

### Changed

- TUI ease-of-use polish: a single subtle empty-state hint with example prompts,
  a grouped `/help` command list (Setup / Chat / Session / Keys), and `?` opens
  help from an empty prompt.
- CI runs push/PR checks on Ubuntu and Windows; macOS checks live in a manual
  `macOS (manual)` workflow, and release darwin arm64/x64 artifacts are
  cross-compiled on Ubuntu so pipelines do not hang on unavailable GitHub-hosted
  macOS runners.
- Redesigned the TUI with a minimal editor layout: compact `>_ kern` brand
  header with quiet metadata, restrained sage/slate truecolor palette, plain
  notice blocks (no boxes, bars or welcome card), thin-ruled input box, new
  placeholder and a quiet slash-command palette with command descriptions.
- CI cancels superseded branch/PR runs while never cancelling in-progress runs
  on `main`.
- Made the GitHub repository public and documented the curl one-command
  installer; release assets and the raw install script are downloadable without
  authentication.

### Validation notes

- Automated tests cover providers, tools, TUI/REPL flows, self-update, Second
  Brain client security and release scripts with mock servers/fake runners;
  live provider calls, live Second Brain requests and OS keychain checks remain
  manual release-checklist items.
- Push/PR CI runs Ubuntu and Windows; macOS checks use the manual
  `macOS (manual)` workflow because GitHub-hosted macOS runners were
  capacity-limited. macOS release binaries are cross-compiled on Ubuntu and
  smoke-tested manually on matching hardware.
- Release checklist (`docs/release.md` §5): after publishing, verify the
  compiled v0.2.0 binary reports up to date via `kern --update` and that a
  prior compiled binary installs v0.2.0 with SHA-256 verification; source runs
  report that self-update requires the compiled binary.

## [0.1.0] - 2026-12-27

First v0.1.0 release of Kern, a small, clean coding harness for the terminal.

### Added

- Full-screen alt-screen TUI with a truecolor/16-color palette and plain
  ASCII scrollback fallback for pipes, `-p`, and `--no-tui`.
- Provider presets, custom providers in `providers.json`, `/provider` menu
  with quick session-key connect, provider/model switching, and effort
  mapping.
- Six core workspace tools: `read`, `write`, `edit`, `bash`, `grep`, and
  `glob`, with workspace path checks, sensitive-path blocking, output caps,
  and opt-in `sandbox-exec`/`bwrap` bash sandboxing.
- Interactive `question` tool for structured clarification in the full-screen
  TUI (single/multiple choice, automatic free-form answer row, Esc dismissal,
  Ctrl-C interrupt, panel scrolling with PgUp/PgDn or mouse wheel, adaptive
  narrow-width hints). Advertised only when an interactive question host is
  available; headless and plain scrollback runs keep the six core tools.
- Stronger tool-use system prompt guidance and clearer tool descriptions
  (search before read, read before edit, batch independent calls, dedicated
  file tools over shell edits, `timeout_ms` for long commands, verify results).
- `auto` and `plan` modes, `/mode [auto|plan]`, and Shift+Tab toggling.
- Streaming providers with timeout/retry/rate-limit handling and visible
  retry waits.
- OpenCode Go quota display in the TUI header with `/usage` reset details;
  quota polling runs only for `opencode-go` and can be disabled with
  `--no-usage` / `KERN_USAGE=0`.
- Explicit bounded/cached model fetching, active-provider `/model` picker
  with metadata/filter/refresh, per-provider model memory, and saved default
  model overrides in `config.json`.
- Context token estimates in `/status`, `/compact` summarization with
  append-only compact session snapshots, and automatic context compaction at
  85% when a token limit is known (disabled with `KERN_AUTO_COMPACT=0`).
- JSONL sessions (0600) with `--continue`, `--session`, and interactive
  `/sessions` resume/rename/delete overlay; secret redaction and validation.
- Default per-turn step budget of 100 (`--max-steps` / `KERN_MAX_STEPS`).
- In-memory write/edit undo checkpoints with `/undo [n]` (2 MB snapshot cap,
  50-entry stack, exact bytes/modes, plan-mode rejection, cancellation-safe
  prevalidation).
- Opt-in OS keychain support via `--keychain`/`KERN_KEYCHAIN=1`/`--no-keychain`
  using macOS Keychain (`security -i` over stdin), Linux libsecret
  (`secret-tool`), and Windows Credential Manager (encoded PowerShell over
  stdin), with batched Windows lookups and env-var precedence.
- Plain scrollback commands `/mode`, `/status`, `/diff`, `/undo [n]`,
  `/compact`, `/help`, `/clear`, and `/exit`/`/quit`.
- `--doctor` diagnostics for config, permissions, provider/model list,
  sandbox, keychain opt-in, and redaction.
- Benchmark scaffolding: `--json` headless result output, deterministic local
  mock-provider harness benchmark, SWE-bench local/Docker prediction adapter
  with metrics, and a Harbor/Terminal-Bench installed-agent adapter. Recorded
  v0.1.0 results/metrics live under `benchmarks/results/2026-12-27-v0.1.0/`.
- Release prep: CHANGELOG/release notes, maintainer checklist,
  cross-platform artifact build script, and tag-triggered GitHub release
  workflow with SHA-256 checksums.
- Unit/integration tests covering providers, tools, TUI rendering/input,
  sessions, compaction, undo, keychain, diagnostics, and CLI flows; CI runs
  typecheck/tests/build on Linux, macOS, and Windows.

### Validation notes

- Automated tests exercise OS keychain behavior with injected fake runners
  and command backends. Live OS keychain smoke tests on macOS, Linux, and
  Windows are a manual release-checklist item (see `docs/release.md`) and are
  not executed by CI.
- GitHub repository visibility is a release-time decision; if the repository
  remains private, release downloads follow repository access permissions.
  (Superseded: the repository is now public; see 0.2.0.)
