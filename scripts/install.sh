#!/bin/sh
# Install Kern from GitHub releases with SHA-256 verification.
#
# Usage:
#   scripts/install.sh [version]
#
# Examples:
#   scripts/install.sh            # latest release
#   scripts/install.sh v0.1.0     # a specific tag (also accepts 0.1.0)
#
# Environment:
#   KERN_VERSION       release tag when no positional version is given
#   KERN_INSTALL_DIR   destination directory (default: $HOME/.local/bin)
#   KERN_BIN_NAME      installed command name (default: kern)
#   KERN_REPO          GitHub repo owner/name (default: stawan15/kern)
set -eu

REPO="${KERN_REPO:-stawan15/kern}"
INSTALL_DIR="${KERN_INSTALL_DIR:-${HOME:?HOME is not set}/.local/bin}"
BIN_NAME="${KERN_BIN_NAME:-kern}"
VERSION="${1:-${KERN_VERSION:-latest}}"

fail() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

info() {
  printf '%s\n' "$*"
}

command -v uname >/dev/null 2>&1 || fail "uname is required"
os=$(uname -s)
arch=$(uname -m)
case "$os" in
  Darwin) os_name=darwin ;;
  Linux) os_name=linux ;;
  *)
    fail "unsupported OS: $os (this installer supports macOS and Linux; use the manual Windows steps in README.md)"
    ;;
esac
case "$arch" in
  arm64 | aarch64) arch_name=arm64 ;;
  x86_64 | amd64) arch_name=x64 ;;
  *) fail "unsupported architecture: $arch" ;;
esac
asset="kern-${os_name}-${arch_name}"

case "$VERSION" in
  latest) tag="" ;;
  v*) tag="$VERSION" ;;
  [0-9]*) tag="v$VERSION" ;;
  *) fail "invalid version: $VERSION (use latest, v0.1.0, or 0.1.0)" ;;
esac

tmp="${TMPDIR:-/tmp}/kern-install.$$"
cleanup() {
  rm -rf "$tmp"
}
trap cleanup EXIT HUP INT TERM
mkdir -p "$tmp"

has_gh=0
if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
  has_gh=1
fi

if [ -z "$tag" ]; then
  if [ "$has_gh" = 1 ]; then
    tag=$(gh release view --repo "$REPO" --json tagName --jq .tagName 2>/dev/null || true)
  fi
  if [ -z "$tag" ] && command -v curl >/dev/null 2>&1; then
    tag=$(
      curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/${REPO}/releases/latest" 2>/dev/null |
        sed 's#.*/##' || true
    )
  fi
  [ -n "$tag" ] || fail "could not determine the latest release; pass a version (for example v0.1.0) or run 'gh auth login' for a private repository"
  case "$tag" in
    v*) ;;
    *) tag="v$tag" ;;
  esac
fi

if [ "$has_gh" = 1 ]; then
  gh release download "$tag" --repo "$REPO" --dir "$tmp" \
    --pattern "$asset" --pattern SHA256SUMS --clobber >/dev/null ||
    fail "failed to download $tag from $REPO (does the release exist?)"
elif command -v curl >/dev/null 2>&1; then
  base="https://github.com/${REPO}/releases/download/${tag}"
  curl -fsSL "${base}/${asset}" -o "$tmp/$asset" ||
    fail "failed to download $asset (private repository? run 'gh auth login' or download manually from GitHub releases)"
  curl -fsSL "${base}/SHA256SUMS" -o "$tmp/SHA256SUMS" ||
    fail "failed to download SHA256SUMS"
else
  fail "either an authenticated gh CLI or curl is required"
fi

[ -f "$tmp/$asset" ] || fail "downloaded archive is missing $asset"
[ -f "$tmp/SHA256SUMS" ] || fail "downloaded checksum file is missing SHA256SUMS"

expected=$(awk -v asset="$asset" '$2 == asset { print $1; exit }' "$tmp/SHA256SUMS")
[ -n "$expected" ] || fail "SHA256SUMS has no entry for $asset"
if command -v shasum >/dev/null 2>&1; then
  actual=$(shasum -a 256 "$tmp/$asset" | awk '{ print $1 }')
elif command -v sha256sum >/dev/null 2>&1; then
  actual=$(sha256sum "$tmp/$asset" | awk '{ print $1 }')
else
  fail "no SHA-256 tool found (need shasum or sha256sum)"
fi
[ "$actual" = "$expected" ] || fail "SHA-256 mismatch for $asset (expected $expected, got $actual)"
info "Verified $asset ($actual)"

mkdir -p "$INSTALL_DIR"
dest="$INSTALL_DIR/$BIN_NAME"
staged="$INSTALL_DIR/.${BIN_NAME}.tmp.$$"
if ! cp "$tmp/$asset" "$staged"; then
  rm -f "$staged"
  fail "could not copy $asset into $INSTALL_DIR"
fi
chmod 755 "$staged" || {
  rm -f "$staged"
  fail "could not mark $staged executable"
}
if ! mv -f "$staged" "$dest"; then
  rm -f "$staged"
  fail "could not install to $dest"
fi

installed_version=$("$dest" --version 2>/dev/null || true)
case "$installed_version" in
  "kern "*) ;;
  *)
    fail "installed binary failed smoke test (unexpected version output: ${installed_version:-empty})"
    ;;
esac
info "Installed $installed_version to $dest"

case ":${PATH:-}:" in
  *":${INSTALL_DIR}:"*) ;;
  *)
    info ""
    info "Add ${INSTALL_DIR} to PATH:"
    info "  export PATH=\"${INSTALL_DIR}:\$PATH\""
    info "Add that line to ~/.zshrc or ~/.bashrc to make it permanent."
    ;;
esac
