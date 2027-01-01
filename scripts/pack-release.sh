#!/usr/bin/env bash
# Packs a shareable bundle: chrome zip + server source + setup scripts +
# docs. Output: dist/autodom-<version>-share.tar.gz / .zip
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

VERSION="$(node -p "require('./extension/manifest.json').version")"
STAGE="dist/autodom-${VERSION}-share"
TARBALL="dist/autodom-${VERSION}-share.tar.gz"
ZIPBALL="dist/autodom-${VERSION}-share.zip"

echo "[*] Packing AutoDOM v${VERSION} for sharing..."

# 1. Build Chrome bundle
bash scripts/build-chrome.sh

# 2. Stage everything end-users need
rm -rf "$STAGE"
mkdir -p "$STAGE"

# Pre-built Chrome bundle
cp "dist/autodom-chrome-${VERSION}.zip"   "$STAGE/"

# Source needed for setup.sh / setup.ps1 to install MCP server locally
mkdir -p "$STAGE/server"
rsync -a --exclude 'node_modules' --exclude '.DS_Store' server/ "$STAGE/server/"

mkdir -p "$STAGE/extension"
# Never ship the marker the bridge writes into an owned ~/AutoDOM/extension: it
# names one machine's install (build-chrome.sh excludes it the same way).
rsync -a --exclude '.DS_Store' --exclude '/install-marker.json' extension/ "$STAGE/extension/"

mkdir -p "$STAGE/scripts"
cp scripts/build-chrome.sh   "$STAGE/scripts/"
cp scripts/update-unpacked.mjs "$STAGE/scripts/"
# The bundled setup.sh / setup.ps1 call both of these directly — the
# JetBrains config upsert and the MCP handshake health check. Omitting
# them breaks setup inside the share bundle.
cp scripts/jetbrains-mcp-upsert.mjs "$STAGE/scripts/"
cp scripts/mcp-selftest.mjs "$STAGE/scripts/"
# Registers the com.autodom.bridge native-messaging helper (Bridge check / Fix).
cp scripts/native-host-install.mjs "$STAGE/scripts/"

mkdir -p "$STAGE/enterprise"
rsync -a --exclude '.DS_Store' enterprise/ "$STAGE/enterprise/"
chmod +x "$STAGE/enterprise/install.sh"

cp setup.sh setup.ps1 update.sh "$STAGE/"
chmod +x "$STAGE/setup.sh" "$STAGE/update.sh" "$STAGE/scripts/"*.sh

cat > "$STAGE/QUICKSTART.txt" <<EOF
AutoDOM v${VERSION} — Quick Start
=================================

Recommended: auto-updating install
----------------------------------
macOS / Linux / Git Bash (WSL only with a browser inside WSL):
    ./setup.sh

Windows (PowerShell):
    powershell -ExecutionPolicy Bypass -File .\\setup.ps1

The setup script installs the MCP server and writes verified policy files for
Chrome/Edge and best-effort Brave. After restarting the browser, confirm
AutoDOM under ExtensionSettings on its policy page. Once active, it updates
from:
  https://eziocode.github.io/autodom-extension/updates.xml

Chrome does not update an extension loaded with "Load unpacked" by itself;
AutoDOM's own bridge does that while it runs.

Arc, Ulaa, and other Chromium browsers use the unpacked/manual path unless
their vendor-managed extension policy support is verified separately.

Manual developer-only install (no admin):
    ./setup.sh --no-auto-update
    chrome://extensions → Developer mode → Load unpacked → extension/
    To update later without admin: run  bash update.sh  then click Reload in extensions page.

Restart your IDE. Click AutoDOM's icon, then the gear: Status should say "Ready".

Full docs: https://github.com/eziocode/autodom-extension
EOF

# 3. Compress
echo "[*] Creating $TARBALL ..."
tar -czf "$TARBALL" -C dist "autodom-${VERSION}-share"

echo "[*] Creating $ZIPBALL ..."
(cd dist && zip -qr "autodom-${VERSION}-share.zip" "autodom-${VERSION}-share")

# 4. Report
echo ""
echo "[OK] Bundle ready:"
echo "       $TARBALL  ($(du -h "$TARBALL" | awk '{print $1}'))"
echo "       $ZIPBALL  ($(du -h "$ZIPBALL" | awk '{print $1}'))"
echo ""
echo "Stage dir kept at: $STAGE"
