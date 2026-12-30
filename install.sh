#!/bin/sh
set -eu

REPO_URL='https://github.com/tranhoanghuybh-rgb/quota-panel-public'
VERSION='v1.2.0'
EXPECTED="${QUOTA_PANEL_SHA256:-}"
VSIX_PATH=''
TMP_DIR=''

cleanup() {
    if [ -n "$TMP_DIR" ]; then
        rm -rf "$TMP_DIR"
    fi
}
trap cleanup EXIT HUP INT TERM

die() {
    printf 'Error: %s\n' "$1" >&2
    exit "${2:-1}"
}

while [ "$#" -gt 0 ]; do
    case "$1" in
        --vsix)
            [ "$#" -ge 2 ] || die '--vsix requires a file path.' 2
            VSIX_PATH="$2"
            shift 2 ;;
        --version)
            [ "$#" -ge 2 ] || die '--version requires a release tag.' 2
            VERSION="$2"
            shift 2 ;;
        --sha256)
            [ "$#" -ge 2 ] || die '--sha256 requires a SHA-256 digest.' 2
            EXPECTED="$2"
            shift 2 ;;
        -h|--help)
            printf '%s\n' 'Usage: install.sh [--vsix <file>] [--version <tag>] [--sha256 <hex>]'
            exit 0 ;;
        *)
            die "unknown option: $1" 2 ;;
    esac
done

if [ -n "$VSIX_PATH" ]; then
    [ -f "$VSIX_PATH" ] || die "local VSIX not found: $VSIX_PATH"
    TARGET_VSIX="$VSIX_PATH"
else
    [ -n "$EXPECTED" ] || die 'SHA-256 digest is required for remote downloads. Pass --sha256 <hex> (or QUOTA_PANEL_SHA256), or use --vsix <local-file>.'
    case "$VERSION" in
        ''|*'..'*|*[!A-Za-z0-9._-]*) die "invalid version tag: $VERSION" 2 ;;
    esac
    EXPECTED_LC=$(printf '%s' "$EXPECTED" | tr 'A-F' 'a-f')
    case "$EXPECTED_LC" in
        *[!0-9a-f]*) die 'invalid SHA-256 digest (expected 64 hex characters).' 2 ;;
    esac
    [ "${#EXPECTED_LC}" -eq 64 ] || die 'invalid SHA-256 digest (expected 64 hex characters).' 2

    TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/quota-panel.XXXXXX")
    TARGET_VSIX="$TMP_DIR/quota-panel.vsix"
    URL="$REPO_URL/releases/download/$VERSION/quota-panel.vsix"
    if command -v curl >/dev/null 2>&1; then
        curl -fsSL "$URL" -o "$TARGET_VSIX"
    elif command -v wget >/dev/null 2>&1; then
        wget -qO "$TARGET_VSIX" "$URL"
    else
        die 'curl or wget is required to download the VSIX.'
    fi
    if command -v sha256sum >/dev/null 2>&1; then
        ACTUAL=$(sha256sum "$TARGET_VSIX" | awk '{print $1}' | tr 'A-F' 'a-f')
    elif command -v shasum >/dev/null 2>&1; then
        ACTUAL=$(shasum -a 256 "$TARGET_VSIX" | awk '{print $1}' | tr 'A-F' 'a-f')
    else
        die 'sha256sum or shasum is required to verify the download.'
    fi
    [ "$ACTUAL" = "$EXPECTED_LC" ] || die "SHA-256 mismatch (got: $ACTUAL). Installation aborted."
fi

for extra in \
    "$HOME/.local/bin" /opt/homebrew/bin /usr/local/bin \
    /usr/share/antigravity-ide/bin /usr/share/antigravity/bin \
    /opt/antigravity-ide/bin /opt/antigravity/bin \
    /snap/antigravity-ide-snap/current/usr/share/antigravity-ide/bin /snap/bin \
    "/Applications/Antigravity IDE.app/Contents/Resources/app/bin" \
    "/Applications/Antigravity.app/Contents/Resources/app/bin" \
    "/Applications/Visual Studio Code.app/Contents/Resources/app/bin"; do
    case ":${PATH:-}:" in
        *":$extra:"*) ;;
        *) PATH="${PATH:+$PATH:}$extra" ;;
    esac
done
export PATH

CLI=''
for candidate in antigravity antigravity-ide code; do
    if command -v "$candidate" >/dev/null 2>&1; then
        CLI=$(command -v "$candidate")
        break
    fi
done

if [ -n "$CLI" ]; then
    "$CLI" --install-extension "$TARGET_VSIX" --force
    printf '%s\n' 'Quota Panel installed. Reload your IDE window and open Quota Panel from the sidebar or status bar.'
else
    mkdir -p "$HOME/Downloads"
    DEST="$HOME/Downloads/quota-panel.vsix"
    SRC_ABS="$(CDPATH='' cd -- "$(dirname -- "$TARGET_VSIX")" && pwd -P)/$(basename -- "$TARGET_VSIX")"
    DEST_ABS="$(CDPATH='' cd -- "$HOME/Downloads" && pwd -P)/quota-panel.vsix"
    [ "$SRC_ABS" = "$DEST_ABS" ] || cp "$TARGET_VSIX" "$DEST"
    printf '%s\n' "Saved VSIX to $DEST. Open Extensions (Ctrl+Shift+X / Cmd+Shift+X) -> ... -> Install from VSIX..."
fi
