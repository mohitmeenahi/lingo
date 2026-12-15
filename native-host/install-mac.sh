#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 1 ]]; then
  echo "Usage: ./install-mac.sh <LINGO_EXTENSION_ID>"
  echo "Copy your Lingo extension ID from brave://extensions first."
  exit 1
fi

EXT_ID="$1"
DIR="$(cd "$(dirname "$0")" && pwd)"
HOST_PY="$DIR/lingo-host.py"
chmod +x "$HOST_PY"

TARGETS=(
  "$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
  "$HOME/Library/Application Support/Chromium/NativeMessagingHosts"
)

MANIFEST_JSON=$(sed \
  -e "s|__HOST_PATH__|$HOST_PY|g" \
  -e "s|__EXTENSION_ID__|$EXT_ID|g" \
  "$DIR/com.lingo.exact_helper.json")

for TARGET in "${TARGETS[@]}"; do
  mkdir -p "$TARGET"
  printf '%s\n' "$MANIFEST_JSON" > "$TARGET/com.lingo.exact_helper.json"
  echo "Installed: $TARGET/com.lingo.exact_helper.json"
done

echo "Done. Ensure yt-dlp and ffmpeg are installed (e.g. brew install yt-dlp ffmpeg)."
