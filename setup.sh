#!/bin/bash
# AutoDOM from a clone or a share bundle (macOS, Linux): installs what the server needs, tests that it
# starts, and then asks what to set up, as `autodom setup` does (server/setup). An npm install needs no
# script: npm install -g @aswincodes/autodom && autodom setup

set -euo pipefail

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SERVER_DIR="$SCRIPT_DIR/server"
SETUP="$SERVER_DIR/setup/cli.js"
ENTERPRISE_SCRIPT="$SCRIPT_DIR/enterprise/install.sh"
# The ID of every official release (the key in extension/manifest.json).
DEFAULT_EXTENSION_ID="kpjdffgogiajnkajnjneiboaincnaokf"

usage() {
    cat <<EOF
Usage: ./setup.sh [options]

Installs the server's packages, tests the server, then asks which browsers, AI tools and
skill files to set up.

  --name, -n <name>      another name for the entry than autodom
  --port, -p <port>      another port than 9876
  --extension-id <id>    the ID of an extension that you signed yourself
  --company-policy       also install the extension by browser policy, for this whole computer.
                         Asks for the administrator's password. Chrome and Edge, best-effort
                         Brave; Arc/Ulaa and other browsers need the steps that setup shows.
  --no-auto-update, --enable-auto-update
                         do nothing any more: the policy is only installed with --company-policy

Everything else goes to setup itself:

EOF
}

ARGS=()
PORT=9876
EXTENSION_ID="${AUTODOM_EXTENSION_ID:-$DEFAULT_EXTENSION_ID}"
POLICY="no"
LOOK="no" # only shows or takes out: installs nothing
HELP="no"
need() {
    if [ "$1" -lt 2 ]; then
        echo -e "${RED}✗ Missing value for $2${NC}"
        exit 3
    fi
}
while [ $# -gt 0 ]; do
    case "$1" in
        --name|-n) need $# "$1"; ARGS+=(--name "$2"); shift ;;
        --port|-p) need $# "$1"; PORT="$2"; ARGS+=(--port "$2"); shift ;;
        --port=*) PORT="${1#*=}"; ARGS+=("$1") ;;
        --extension-id) need $# "$1"; EXTENSION_ID="$2"; ARGS+=(--extension-id "$2"); shift ;;
        --extension-id=*) EXTENSION_ID="${1#*=}"; ARGS+=("$1") ;;
        --company-policy) POLICY="yes" ;;
        --no-auto-update|--enable-auto-update)
            echo -e "${YELLOW}$1 does nothing any more. The browser policy is only installed with --company-policy.${NC}" ;;
        --help|-h) HELP="yes" ;;
        --dry-run|--status|--uninstall|--firefox) LOOK="yes"; ARGS+=("$1") ;;
        *) ARGS+=("$1") ;;
    esac
    shift
done

if ! command -v node >/dev/null 2>&1; then
    echo -e "${RED}✗ Node.js not found.${NC} Install v20.19+, v22.12+ or v23+ from https://nodejs.org"
    exit 1
fi
if ! node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit((a === 20 && b >= 19) || (a === 22 && b >= 12) || a >= 23 ? 0 : 1)'; then
    echo -e "${RED}✗ Node.js v20.19+, v22.12+ or v23+ is needed (found $(node -v))${NC}"
    exit 1
fi

if [ "$HELP" = "yes" ]; then
    usage
    exec node "$SETUP" --help
fi
if [ "$LOOK" = "yes" ]; then
    if [ "$POLICY" = "yes" ]; then
        echo -e "${RED}✗ --company-policy does not go with --dry-run, --status, --uninstall or --firefox${NC}"
        exit 3
    fi
    exec node "$SETUP" "${ARGS[@]}"
fi
# Before anything is installed: are the options right, and is there a terminal to ask in, or --yes?
node "$SETUP" --check ${ARGS[@]+"${ARGS[@]}"} || exit $?
if ! [[ "$EXTENSION_ID" =~ ^[a-p]{32}$ ]]; then
    echo -e "${RED}✗ Invalid extension ID '$EXTENSION_ID': it has 32 letters from a to p${NC}"
    exit 3
fi

echo "Installing the server's packages…"
if ! NPM_OUTPUT="$(cd "$SERVER_DIR" && npm install --silent --no-audit --no-fund 2>&1)"; then
    echo -e "${RED}✗ npm install failed in $SERVER_DIR${NC}"
    printf '%s\n' "$NPM_OUTPUT"
    exit 1
fi
echo -e "${GREEN}✓${NC} Packages installed"

# A real MCP handshake. Another AutoDOM server may hold the port: this one joins it, which is fine.
# 20 s: joining takes up to 12.
echo "Testing the server…"
if ! TEST_OUTPUT="$(node "$SCRIPT_DIR/scripts/mcp-selftest.mjs" "$SERVER_DIR/index.js" --port "$PORT" --timeout 20000 2>&1)"; then
    echo -e "${RED}✗ The server does not answer${NC}"
    printf '%s\n' "$TEST_OUTPUT"
    exit 1
fi
echo -e "${GREEN}✓${NC} The server answers on port $PORT"

if [ "$POLICY" = "yes" ]; then
    echo "Installing the browser policy. This needs the administrator's password."
    if AUTODOM_EXTENSION_ID="$EXTENSION_ID" sudo -E bash "$ENTERPRISE_SCRIPT"; then
        echo -e "${GREEN}✓${NC} Policy files installed. Restart the browser, then look for ExtensionSettings on its policy page"
    else
        echo -e "${YELLOW}! The policy was not installed. Later: sudo AUTODOM_EXTENSION_ID=$EXTENSION_ID \"$ENTERPRISE_SCRIPT\"${NC}"
    fi
fi

echo ""
exec node "$SETUP" ${ARGS[@]+"${ARGS[@]}"}
