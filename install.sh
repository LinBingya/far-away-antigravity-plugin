#!/usr/bin/env bash
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DST="${HOME}/.gemini/config/plugins/far-away"

mkdir -p "${DST}"
for item in plugin.json README.md LICENSE assets themes sidecars; do
  if [ -e "${SRC}/${item}" ]; then
    rm -rf "${DST:?}/${item}"
    cp -R "${SRC}/${item}" "${DST}/${item}"
  fi
done

echo ""
echo "Installed Far Away plugin to: ${DST}"
echo "Next steps:"
echo "  1. Restart or refresh Antigravity."
echo "  2. Open Settings -> Appearance -> Preset to select any '海沙风云' theme."
echo "  3. Click '+' in the top-right side pane and pick '上下文档案' for live context telemetry."
