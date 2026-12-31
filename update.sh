#!/usr/bin/env bash
# AutoDOM — Unpacked install updater
#
# For a share bundle: checks the signed updates-signed.json and the SHA-256, then
# replaces server/ and extension/ together. A clean clone is moved to the release
# tag with Git; one with local changes is left alone.
# No admin/sudo required.
#
# Usage:
#   bash update.sh
#
# After running, go to your browser's extensions page (chrome://extensions),
# find AutoDOM and click the ↺ Reload button.

set -euo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'
CYAN='\033[0;36m'; BOLD='\033[1m'; NC='\033[0m'

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
if ! command -v node >/dev/null 2>&1; then
  echo -e "${RED}✗${NC} Node.js 20.19+, 22.12+ or 23+ is required."
  exit 1
fi

exec node "$SCRIPT_DIR/scripts/update-unpacked.mjs" "$@"
