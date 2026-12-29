#!/bin/sh
# Install Kern from GitHub releases with SHA-256 verification.
#
# Usage:
#   scripts/install.sh [version]
#
# Examples:
#   scripts/install.sh            # latest release
#   scripts/install.sh v1.2.3     # a specific tag (also accepts 1.2.3)
#
# Environment:
#   KERN_VERSION             release tag when no positional version is given
#   KERN_INSTALL_DIR         destination directory (default: $HOME/.local/bin)
#   KERN_BIN_NAME            installed command name (default: kern)
#   KERN_REPO                GitHub repo owner/name (default: stawan15/kern)
#   KERN_OMARCHY_LAUNCHER    auto (default), 1/true/on, or 0/false/off
#                            (auto adds an Omarchy TUI launcher when Omarchy is detected)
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

validate_tag() {
  if [ "$(printf '%s' "$1" | tr -d '\n')" != "$1" ]; then
    fail "invalid version: version must not contain newlines"
  fi
  printf '%s' "$1" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$' ||
    fail "invalid version: $1 (expected vMAJOR.MINOR.PATCH, for example v1.2.3)"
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
is_omarchy=0
if [ -n "$(printf '%s' "${OMARCHY_PATH:-}" | tr -d '[:space:]')" ]; then
  is_omarchy=1
elif [ "$os_name" = "linux" ]; then
  if command -v omarchy >/dev/null 2>&1 || [ -d /usr/share/omarchy ] || [ -e /usr/bin/omarchy ]; then
    is_omarchy=1
  fi
fi

case "$VERSION" in
  latest) tag="" ;;
  v*) tag="$VERSION" ;;
  [0-9]*) tag="v$VERSION" ;;
  *) fail "invalid version: $VERSION (use latest, v1.2.3, or 1.2.3)" ;;
esac
if [ -n "$tag" ]; then
  validate_tag "$tag"
fi

tmp=$( (umask 077; mktemp -d "${TMPDIR:-/tmp}/kern-install.XXXXXX") ) ||
  fail "could not create a temporary directory"
chmod 700 "$tmp" 2>/dev/null || true
staged=""
cleanup() {
  rm -rf "$tmp"
  if [ -n "$staged" ]; then
    rm -f "$staged"
  fi
}
trap cleanup 0
trap 'cleanup; exit 1' HUP INT TERM

has_gh=0
if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
  has_gh=1
fi
if [ "$has_gh" = 0 ] && ! command -v curl >/dev/null 2>&1; then
  fail "either an authenticated gh CLI or curl is required"
fi

if [ -z "$tag" ]; then
  if [ "$has_gh" = 1 ]; then
    resolved=$(gh release view --repo "$REPO" --json tagName --jq .tagName 2>/dev/null) || resolved=""
    case "$resolved" in
      v*) tag="$resolved" ;;
    esac
  fi
  if [ -z "$tag" ] && command -v curl >/dev/null 2>&1; then
    if url=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/${REPO}/releases/latest" 2>/dev/null); then
      candidate=${url##*/}
      case "$candidate" in
        v*) tag="$candidate" ;;
      esac
    fi
  fi
  [ -n "$tag" ] || fail "could not determine the latest release; pass a version (for example v1.2.3) or run 'gh auth login' for a private repository"
  validate_tag "$tag"
fi

download_ok=0
if [ "$has_gh" = 1 ]; then
  rm -f "$tmp/$asset" "$tmp/SHA256SUMS"
  if gh release download "$tag" --repo "$REPO" --dir "$tmp" \
    --pattern "$asset" --pattern SHA256SUMS --clobber >/dev/null 2>&1 &&
    [ -f "$tmp/$asset" ] && [ -f "$tmp/SHA256SUMS" ]; then
    download_ok=1
  fi
fi
if [ "$download_ok" = 0 ] && command -v curl >/dev/null 2>&1; then
  rm -f "$tmp/$asset" "$tmp/SHA256SUMS"
  base="https://github.com/${REPO}/releases/download/${tag}"
  if curl -fsSL "${base}/${asset}" -o "$tmp/$asset" &&
    curl -fsSL "${base}/SHA256SUMS" -o "$tmp/SHA256SUMS"; then
    download_ok=1
  fi
fi
[ "$download_ok" = 1 ] ||
  fail "failed to download $tag ($asset) from $REPO; check the release exists and run 'gh auth login' for a private repository"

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
staged=$(mktemp "$INSTALL_DIR/.${BIN_NAME}.tmp.XXXXXX") ||
  fail "could not create a staging file in $INSTALL_DIR"
if ! cp "$tmp/$asset" "$staged"; then
  rm -f "$staged"
  fail "could not copy $asset into $INSTALL_DIR"
fi
if ! chmod 755 "$staged"; then
  rm -f "$staged"
  fail "could not mark $staged executable"
fi
expected_version="kern ${tag#v}"
if ! smoke=$("$staged" --version 2>/dev/null); then
  rm -f "$staged"
  fail "downloaded binary failed smoke test (running --version returned an error)"
fi
if [ "$smoke" != "$expected_version" ]; then
  rm -f "$staged"
  fail "downloaded binary version mismatch: expected '$expected_version', got '${smoke:-empty}'"
fi
if ! mv -f "$staged" "$dest"; then
  rm -f "$staged"
  fail "could not install to $dest"
fi
info "Installed $smoke to $dest"

install_omarchy_launcher() {
  launcher_mode=$(printf '%s' "${KERN_OMARCHY_LAUNCHER:-auto}" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')
  case "$launcher_mode" in
    0 | false | off | no) return 0 ;;
    auto | "") launcher_mode=auto ;;
    1 | true | on | yes) ;;
    *)
      info "Unknown KERN_OMARCHY_LAUNCHER value; using auto"
      launcher_mode=auto
      ;;
  esac
  if [ "$launcher_mode" = "auto" ] && [ "$is_omarchy" != "1" ]; then
    return 0
  fi
  if command -v omarchy >/dev/null 2>&1 &&
    omarchy tui install Kern "$dest" tile utilities-terminal >/dev/null 2>&1; then
    info "Added Omarchy launcher: Kern (Super + Space)"
    return 0
  fi
  info ""
  info "Could not add an Omarchy launcher automatically. To add one, run:"
  info "  omarchy tui install Kern \"$dest\" tile utilities-terminal"
}
install_omarchy_launcher

case ":${PATH:-}:" in
  *":${INSTALL_DIR}:"*) ;;
  *)
    info ""
    info "Add ${INSTALL_DIR} to PATH:"
    info "  export PATH=\"${INSTALL_DIR}:\$PATH\""
    info "Add that line to ~/.zshrc or ~/.bashrc to make it permanent."
    ;;
esac
