#!/bin/sh
set -eu

REPO="bernajaber/boxy"
APPIMAGE_URL="https://github.com/$REPO/releases/latest/download/Boxy-linux-x86_64.AppImage"
ICON_URL="https://raw.githubusercontent.com/$REPO/main/apps/desktop/resources/icon.png"

fail() {
  printf 'Boxy installer: %s\n' "$1" >&2
  exit 1
}

[ "$(uname -s)" = "Linux" ] || fail "This installer is for Linux only."
case "$(uname -m)" in
  x86_64|amd64) ;;
  *) fail "Unsupported architecture: $(uname -m). Only x86_64 is supported." ;;
esac
[ "$(id -u)" != 0 ] || fail "Run this installer as a regular user, not root."

download() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$2" "$1"
  else
    fail "Install curl or wget to download Boxy."
  fi
}

ask() {
  # Read from the terminal even when the script itself comes from curl | sh.
  # A failed redirect on a special builtin would exit sh, so probe in a subshell.
  (: </dev/tty) 2>/dev/null || return 1
  printf '%s [y/N] ' "$1" >/dev/tty
  read -r answer </dev/tty || return 1
  case "$answer" in
    y|Y|yes|YES) return 0 ;;
    *) return 1 ;;
  esac
}

# Ubuntu 24.04+ blocks unprivileged user namespaces, which the Chromium sandbox needs, for
# binaries without an AppArmor profile that allows them. Offer a per-app profile instead of
# turning the protection off system-wide. Set N8N_WERK_APPARMOR=yes or no to skip the prompt.
apparmor_profile() {
  cat <<EOF
abi <abi/4.0>,
include <tunables/global>

profile $PROFILE_NAME "$PROFILE_PATH" flags=(unconfined) {
  userns,
  include if exists <local/$PROFILE_NAME>
}
EOF
}

setup_apparmor() {
  [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)" = 1 ] || return 0
  command -v apparmor_parser >/dev/null 2>&1 || return 0
  # AppArmor matches the resolved path, so follow symlinks such as a linked home directory.
  PROFILE_PATH=$(readlink -f "$TARGET")
  # Name the profile after its path, so installs by other users or in other folders keep theirs.
  PROFILE_NAME="boxy-$(printf '%s' "$PROFILE_PATH" | cksum | cut -d' ' -f1)"
  APPARMOR_PROFILE="/etc/apparmor.d/$PROFILE_NAME"
  if [ -f "$APPARMOR_PROFILE" ] && [ "$(cat "$APPARMOR_PROFILE")" = "$(apparmor_profile)" ]; then
    return 0
  fi

  printf '\nThis system restricts unprivileged user namespaces, which the Chromium sandbox needs.\n'
  printf 'An AppArmor profile at %s can allow them for %s only.\n' "$APPARMOR_PROFILE" "$PROFILE_PATH"
  case "$PROFILE_PATH" in
    *[\"*?@^{}\[\]]*)
      printf 'The install path has characters AppArmor treats as patterns. See %s\n' "$APPARMOR_DOCS"
      return 0
      ;;
  esac

  case "${N8N_WERK_APPARMOR:-}" in
    yes) ;;
    no) printf 'Skipped. See %s\n' "$APPARMOR_DOCS"; return 0 ;;
    *)
      if ! ask 'Install the AppArmor profile now (uses sudo)?'; then
        printf 'Skipped. Boxy will not start until the profile is installed. See %s\n' "$APPARMOR_DOCS"
        return 0
      fi
      ;;
  esac

  if apparmor_profile | sudo tee "$APPARMOR_PROFILE" >/dev/null &&
    sudo apparmor_parser -r "$APPARMOR_PROFILE"; then
    printf 'Installed the AppArmor profile %s for Boxy.\n' "$APPARMOR_PROFILE"
  else
    printf 'Could not install the AppArmor profile. See %s\n' "$APPARMOR_DOCS" >&2
  fi
}

APPARMOR_DOCS="https://github.com/$REPO#ubuntu-2404-and-later"
INSTALL_DIR="${N8N_WERK_INSTALL_DIR:-$HOME/.local/bin}"
XDG_DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
DESKTOP_DIR="$XDG_DATA_HOME/applications"
ICON_DIR="$XDG_DATA_HOME/icons/hicolor/512x512/apps"
mkdir -p "$INSTALL_DIR" "$DESKTOP_DIR" "$ICON_DIR"
INSTALL_DIR=$(unset CDPATH; cd -- "$INSTALL_DIR" && pwd -P)
TARGET="$INSTALL_DIR/boxy"

TMP_FILE="$(mktemp "$INSTALL_DIR/.boxy.XXXXXX")"
cleanup() {
  rm -f "$TMP_FILE"
}
trap cleanup EXIT INT TERM

if [ -n "${N8N_WERK_APPIMAGE:-}" ]; then
  # Install a local build instead of the latest release, as CI does.
  cp "$N8N_WERK_APPIMAGE" "$TMP_FILE"
else
  printf 'Downloading Boxy...\n'
  download "$APPIMAGE_URL" "$TMP_FILE"
fi
chmod 755 "$TMP_FILE"
mv -f "$TMP_FILE" "$TARGET"
trap - EXIT INT TERM

if TMP_ICON="$(mktemp "$ICON_DIR/.boxy.png.XXXXXX" 2>/dev/null)"; then
  if download "$ICON_URL" "$TMP_ICON" 2>/dev/null && [ -s "$TMP_ICON" ]; then
    mv -f "$TMP_ICON" "$ICON_DIR/boxy.png" 2>/dev/null || rm -f "$TMP_ICON"
  else
    rm -f "$TMP_ICON"
  fi
fi

cat > "$DESKTOP_DIR/boxy.desktop" <<EOF
[Desktop Entry]
Name=Boxy
Comment=An open-source agent workspace for work
Exec="$TARGET" %U
Icon=boxy
StartupWMClass=boxy
Terminal=false
Type=Application
Categories=Development;
EOF

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$DESKTOP_DIR" 2>/dev/null || true
fi

setup_apparmor

printf 'Installed Boxy to %s\n' "$TARGET"
case ":${PATH:-}:" in
  *":$INSTALL_DIR:"*)
    printf 'Run "boxy" or open Boxy from your app launcher.\n'
    ;;
  *)
    printf 'Open Boxy from your app launcher, or run: %s\n' "$TARGET"
    ;;
esac
