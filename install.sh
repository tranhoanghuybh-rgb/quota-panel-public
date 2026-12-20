#!/bin/sh
set -eu

URL='https://github.com/tranhoanghuybh-rgb/quota-panel-public/releases/download/v1.0.3/quota-panel.vsix'
EXPECTED='22ee3e6c78a66219adc5a0ae9d0f042fbac68afef3bebe422cacb6abd03b7ea3'
TMP=$(mktemp "${TMPDIR:-/tmp}/quota-panel.XXXXXX")
trap 'rm -f "$TMP"' EXIT HUP INT TERM

if command -v curl >/dev/null 2>&1; then
    curl -fL "$URL" -o "$TMP"
elif command -v wget >/dev/null 2>&1; then
    wget -O "$TMP" "$URL"
else
    echo 'Lỗi: cần cài curl hoặc wget để tải VSIX.' >&2
    exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
    ACTUAL=$(sha256sum "$TMP" | awk '{print $1}')
elif command -v shasum >/dev/null 2>&1; then
    ACTUAL=$(shasum -a 256 "$TMP" | awk '{print $1}')
else
    echo 'Lỗi: không tìm thấy sha256sum hoặc shasum để kiểm tra tệp.' >&2
    exit 1
fi
if [ "$ACTUAL" != "$EXPECTED" ]; then
    echo "Lỗi: SHA-256 không khớp (nhận được: $ACTUAL). Đã dừng cài đặt." >&2
    exit 1
fi

CLI=
for candidate in antigravity antigravity-ide code; do
    if command -v "$candidate" >/dev/null 2>&1; then
        CLI=$(command -v "$candidate")
        break
    fi
done
if [ -z "$CLI" ]; then
    for candidate in \
        "$HOME/.local/bin/antigravity-ide" \
        "$HOME/.local/bin/antigravity" \
        /usr/share/antigravity-ide/bin/antigravity-ide \
        /usr/share/antigravity/bin/antigravity \
        /opt/antigravity-ide/bin/antigravity-ide \
        /opt/antigravity/bin/antigravity \
        "/Applications/Antigravity IDE.app/Contents/Resources/app/bin/antigravity-ide" \
        "/Applications/Antigravity.app/Contents/Resources/app/bin/antigravity"; do
        if [ -x "$candidate" ]; then
            CLI="$candidate"
            break
        fi
    done
fi

if [ -n "$CLI" ]; then
    "$CLI" --install-extension "$TMP" --force
else
    mkdir -p "$HOME/Downloads"
    cp "$TMP" "$HOME/Downloads/quota-panel.vsix"
    echo 'Đã tải VSIX vào ~/Downloads/quota-panel.vsix. Mở Extensions (Ctrl+Shift+X) → ⋯ → Install from VSIX...'
fi
