# Release checklist

Kern releases are prepared as a reviewed merge request and published only
after explicit maintainer approval. Do **not** create or push tags, or publish
releases, during preparation.

## 1. Preflight

- [ ] `main` is clean and synced with `origin/main` and `github/main`; no open
      MRs remain.
- [ ] `package.json`, `src/version.ts`, `CHANGELOG.md`, `README.md`,
      `site/index.html`, `site/assets/og-image.svg`, the regenerated
      `site/assets/og-image.png`, and `docs/release.md` examples all match the
      intended version.
- [ ] `bun run typecheck`, `bun test`, and `bun run build` pass locally.
- [ ] CI is green on Linux and Windows for the release commit (macOS checks run via the manual `macOS (manual)` workflow when GitHub-hosted macOS runners are available).
- [ ] Confirm repository visibility and whether release artifacts are public
      (the GitHub repository is currently public; change visibility only
      deliberately). For a public repository, verify the unauthenticated
      install path: raw `scripts/install.sh`, release asset and `SHA256SUMS`
      are reachable without auth; update README public/private instructions if
      visibility changes.

## 2. Local artifacts

Build all supported standalone binaries plus checksums:

```sh
bun run release:artifacts
```

This writes to `dist/release/` (gitignored):

- `kern-linux-x64`
- `kern-linux-arm64`
- `kern-darwin-arm64`
- `kern-darwin-x64`
- `kern-windows-x64.exe`
- `SHA256SUMS`

Preview notes extracted from `CHANGELOG.md`:

```sh
bun scripts/release-notes.ts v0.6.0
```

Verify checksums from inside `dist/release/`:

```sh
# Linux
(cd dist/release && sha256sum -c SHA256SUMS)
# macOS
(cd dist/release && shasum -a 256 -c SHA256SUMS)
```

On Windows PowerShell, compare each file hash against the matching
`SHA256SUMS` entry and throw on mismatch. Run the native binary with `--version`
and `--help`.

## 3. CI release workflow

`.github/workflows/release.yml` runs:

- `verify` on every trigger: typecheck, tests, and tag/version/release-notes
  consistency (the tag must be `v<package version>`).
- `build` on a matrix covering Linux x64/arm64, macOS arm64/x64, and Windows
  x64 (macOS arm64/x64 cross-compiled on Ubuntu); all binaries upload as
  workflow artifacts. A binary is smoke-tested
  (`--version` must equal `kern <version>`) only when the runner architecture
  matches its target; cross-compiled targets are build-only in CI and require
  manual smoke testing on matching hardware (see section 4).
- `publish` only on a **pushed `v*` tag** (`github.event_name == 'push'` and
  `github.ref_type == 'tag'`): downloads the artifacts, writes `SHA256SUMS`,
  extracts release notes from `CHANGELOG.md`, and creates or updates the GitHub
  release (uploads assets with `--clobber` and updates notes).

`workflow_dispatch` (including when dispatched against a tag) builds workflow
artifacts without publishing. Only pushing a `v<version>` tag triggers
publishing.

## 4. Manual live smoke checks (per platform)

Record results in the release notes when signing off:

- [ ] `kern --version` matches the tag and `kern --help` prints all flags.
- [ ] All cross-compiled artifacts are smoke-tested on matching hardware; CI
      only build-checks them: `kern-linux-arm64` (Linux arm64),
      `kern-darwin-arm64` (macOS arm64), and `kern-darwin-x64` (macOS x64).
- [ ] `--doctor` completes without printing secrets.
- [ ] Compiled binary `kern --update` reports up to date (or installs a newer
      prerequisite release) with SHA-256 verification; `/update auto on|off`
      persists `autoUpdate` in `config.json` (use an isolated config dir).
- [ ] Interactive TUI starts against a local mock or configured provider,
      `/status`, `/mode`, `/diff`, `/undo`, `/compact`, and `/sessions` work.
- [ ] In a truecolor PTY, the minimal-editor TUI renders the compact header,
      thin-ruled input and side-by-side edit/write diff cards (left/right
      columns; unified fallback on narrow terminals) with the sage/slate
      palette and no theme/hero chrome.
- [ ] Plain REPL (`--no-tui`) commands and Ctrl-C abort work.
- [ ] Optionally, on a disposable OS user/VM, verify live keychain opt-in
      (`--keychain`, `--doctor --keychain`) on macOS, Linux, and Windows.
      Automated CI only exercises keychain backends with fake runners.

## 5. Publishing (requires explicit approval)

1. Update the version in `package.json`, `src/version.ts`, `CHANGELOG.md`,
   `README.md`, `site/index.html`, `site/assets/og-image.svg` (and regenerate
   `.png`), and `docs/release.md`; merge the release MR into `main`.
2. Sync `main` to `github`, then tag `vX.Y.Z` on the release commit and push
   the tag to the remotes (push to GitHub to trigger the release workflow).
3. Watch the release workflow; verify the GitHub release assets,
   `SHA256SUMS`, and release notes. If GitLab releases are used, create the
   corresponding GitLab release from the same tag/assets.
4. After the release assets exist, generate/refresh the Omarchy/Arch package
   recipe for the published tag (or pass `KERN_SHA256SUMS=dist/release/SHA256SUMS`
   with matching artifacts):

   ```sh
   ./scripts/omarchy-pkg.sh vX.Y.Z packaging/omarchy/kern
   ```

5. Verify the README one-command installer (unauthenticated for a public
   repository), plus download/checksum/`--version` from the published release.
   Verify the compiled v0.6.0 binary reports up to date via `kern --update`
   (and `/update`), and that a prior compiled binary installs v0.6.0 with
   SHA-256 verification.
6. Record any platform smoke-test caveats (for example keychain live tests) in
   the release notes.

If a release is broken, delete the release/tag and publish a fixed patch
version rather than rewriting published artifacts.
