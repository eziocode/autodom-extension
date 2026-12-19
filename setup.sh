#!/bin/bash

# ══════════════════════════════════════════════════════════════
#  AutoDOM — One-Click Setup Script
#  Installs server dependencies, cleans up stale listeners,
#  configures your IDE, and prints instructions for loading
#  the browser extension.
# ══════════════════════════════════════════════════════════════

set -euo pipefail

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
BOLD='\033[1m'
NC='\033[0m'

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SERVER_DIR="$SCRIPT_DIR/server"
EXTENSION_DIR="$SCRIPT_DIR/extension"
SERVER_PATH="$SERVER_DIR/index.js"
DEFAULT_PORT=9876
TARGET_PORT=$DEFAULT_PORT
SERVER_NAME="autodom"

# ─── Zero-touch install defaults ───────────────────────────────
# AutoDOM's published Chromium extension ID. Baked into the signed
# manifest (extension/manifest.json `key` field) — every official
# release resolves to exactly this ID. Hardcoding it here means
# setup.sh never has to ask the user.
DEFAULT_EXTENSION_ID="kpjdffgogiajnkajnjneiboaincnaokf"
ENABLE_AUTO_UPDATE="yes"        # default ON — flip to "no" with --no-auto-update
EXTENSION_ID_OVERRIDE=""
AUTO_UPDATE_ENROLLED="no"
AUTO_UPDATE_ENROLL_SKIPPED_REASON=""

usage() {
    cat <<EOF
Usage: ./setup.sh [--name <server-name>] [--port <port>]
                  [--no-auto-update] [--extension-id <32-char-id>]

Examples:
  ./setup.sh                              # zero-touch: server + IDE configs +
                                          # silent extension auto-install
  ./setup.sh --name autodom-brave --port 9878
  ./setup.sh --no-auto-update             # skip the policy install (server only)

Options:
  --name, -n             MCP server name to add to IDE configs (default: autodom)
  --port, -p             WebSocket port for this browser target (default: 9876)
  --no-auto-update       Skip the silent-install policy enrollment.
                         (Default behaviour enrolls automatically — sudo prompt
                         once, then no further interaction.)
  --enable-auto-update   No-op (kept for back-compat — auto-update is the default).
  --extension-id         32-char Chromium extension ID. Defaults to AutoDOM's
                         official published ID. Override only if you've forked
                         and re-signed the extension yourself.
  --help, -h             Show this help
EOF
}

while [ $# -gt 0 ]; do
    case "$1" in
        --name|-n)
            if [ $# -lt 2 ]; then
                echo -e "${RED}✗ Missing value for $1${NC}"
                exit 1
            fi
            SERVER_NAME="$2"
            shift 2
            ;;
        --port|-p)
            if [ $# -lt 2 ]; then
                echo -e "${RED}✗ Missing value for $1${NC}"
                exit 1
            fi
            TARGET_PORT="$2"
            shift 2
            ;;
        --enable-auto-update)
            ENABLE_AUTO_UPDATE="yes"
            shift 1
            ;;
        --no-auto-update)
            ENABLE_AUTO_UPDATE="no"
            shift 1
            ;;
        --extension-id)
            if [ $# -lt 2 ]; then
                echo -e "${RED}✗ Missing value for $1${NC}"
                exit 1
            fi
            EXTENSION_ID_OVERRIDE="$2"
            shift 2
            ;;
        --help|-h)
            usage
            exit 0
            ;;
        *)
            echo -e "${RED}✗ Unknown argument: $1${NC}"
            usage
            exit 1
            ;;
    esac
done

if ! [[ "$TARGET_PORT" =~ ^[0-9]+$ ]] || [ "$TARGET_PORT" -lt 1024 ] || [ "$TARGET_PORT" -gt 65535 ]; then
    echo -e "${RED}✗ Port must be an integer between 1024 and 65535 (found: $TARGET_PORT)${NC}"
    exit 1
fi

if ! [[ "$SERVER_NAME" =~ ^[A-Za-z0-9._-]+$ ]]; then
    echo -e "${RED}✗ Server name may only contain letters, numbers, dot, underscore, and dash${NC}"
    exit 1
fi

SERVER_ARGS=("$SERVER_PATH")
if [ "$TARGET_PORT" -ne "$DEFAULT_PORT" ]; then
    SERVER_ARGS+=("--port" "$TARGET_PORT")
fi

print_mcp_config_json() {
    local root_key="$1"
    local schema="$2"
    ROOT_KEY="$root_key" CONFIG_SCHEMA="$schema" SERVER_NAME="$SERVER_NAME" SERVER_PATH="$SERVER_PATH" TARGET_PORT="$TARGET_PORT" DEFAULT_PORT="$DEFAULT_PORT" node <<'NODE'
const rootKey = process.env.ROOT_KEY;
const schema = process.env.CONFIG_SCHEMA;
const args = [process.env.SERVER_PATH];
if (process.env.TARGET_PORT !== process.env.DEFAULT_PORT) {
  args.push("--port", process.env.TARGET_PORT);
}
const entry = schema === "copilot"
  ? { type: "stdio", command: "node", args }
  : { command: "node", args };
const out = { [rootKey]: { [process.env.SERVER_NAME]: entry } };
process.stdout.write(JSON.stringify(out, null, 2));
NODE
}

upsert_json_server() {
    local file="$1"
    local root_key="$2"
    local schema="$3"
    CONFIG_FILE="$file" ROOT_KEY="$root_key" CONFIG_SCHEMA="$schema" SERVER_NAME="$SERVER_NAME" SERVER_PATH="$SERVER_PATH" TARGET_PORT="$TARGET_PORT" DEFAULT_PORT="$DEFAULT_PORT" node <<'NODE'
const fs = require("fs");

const file = process.env.CONFIG_FILE;
const rootKey = process.env.ROOT_KEY;
const schema = process.env.CONFIG_SCHEMA;
const serverName = process.env.SERVER_NAME;
const args = [process.env.SERVER_PATH];
if (process.env.TARGET_PORT !== process.env.DEFAULT_PORT) {
  args.push("--port", process.env.TARGET_PORT);
}

let cfg = {};
if (fs.existsSync(file)) {
  const raw = fs.readFileSync(file, "utf8").trim();
  if (raw) {
    try {
      cfg = JSON.parse(raw);
    } catch (err) {
      console.error(`Failed to parse JSON config: ${file}: ${err.message}`);
      process.exit(1);
    }
  }
}

if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) cfg = {};
if (!cfg[rootKey] || typeof cfg[rootKey] !== "object" || Array.isArray(cfg[rootKey])) {
  cfg[rootKey] = {};
}

cfg[rootKey][serverName] = schema === "copilot"
  ? { type: "stdio", command: "node", args }
  : { command: "node", args };

fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
NODE
}

# Both JetBrains config files are written by scripts/jetbrains-mcp-upsert.mjs
# so setup.ps1 can call the exact same implementation — the PowerShell
# installer used to have no JetBrains branch at all.
upsert_jetbrains_config() {
    local options_dir="$1"
    local args=(--options-dir "$options_dir" --name "$SERVER_NAME" --arg "$SERVER_PATH")
    if [ "$TARGET_PORT" != "$DEFAULT_PORT" ]; then
        args+=(--arg --port --arg "$TARGET_PORT")
    fi
    node "$SCRIPT_DIR/scripts/jetbrains-mcp-upsert.mjs" "${args[@]}" >/dev/null
}

echo ""
echo -e "${CYAN}══════════════════════════════════════════════════════════${NC}"
echo -e "${BOLD}  🚀 AutoDOM Setup${NC}"
echo -e "${CYAN}══════════════════════════════════════════════════════════${NC}"
echo ""
echo -e "  ${BOLD}Server name:${NC} ${CYAN}$SERVER_NAME${NC}"
echo -e "  ${BOLD}WebSocket port:${NC} ${CYAN}$TARGET_PORT${NC}"
echo ""

# ─── Step 1: Check Node.js ────────────────────────────────────
echo -e "${BLUE}[1/6]${NC} Checking Node.js..."

if ! command -v node &> /dev/null; then
    echo -e "${RED}✗ Node.js not found.${NC}"
    echo "  Install it from https://nodejs.org (v20.19+, v22.12+, or v23+)"
    echo ""
    echo "  macOS (Homebrew):   brew install node"
    echo "  Ubuntu/Debian:      curl -fsSL https://deb.nodesource.com/setup_lts.x | sudo -E bash - && sudo apt-get install -y nodejs"
    exit 1
fi

NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]")
NODE_MINOR=$(node -p "process.versions.node.split('.')[1]")
if ! { { [ "$NODE_MAJOR" -eq 20 ] && [ "$NODE_MINOR" -ge 19 ]; } || { [ "$NODE_MAJOR" -eq 22 ] && [ "$NODE_MINOR" -ge 12 ]; } || [ "$NODE_MAJOR" -ge 23 ]; }; then
    echo -e "${RED}✗ Node.js v20.19+, v22.12+, or v23+ required (found $(node -v))${NC}"
    echo "  Update at https://nodejs.org"
    exit 1
fi
echo -e "${GREEN}✓${NC} Node.js $(node -v)"

# ─── Step 2: Kill stale listeners ─────────────────────────────
echo -e "${BLUE}[2/6]${NC} Cleaning up stale AutoDOM servers on port ${TARGET_PORT}..."

ZOMBIES_KILLED=0

# Preferred path: the reaper (server/native-host.js), the same policy the
# extension's Fix uses. It keeps the live primary and every proxy joined to
# it, and only kills orphans and zombies. Killing a live primary here used to
# set off a re-election race that could leave the port owned by a bridge
# with no lock file, which every later instance then failed to join.
if [ -d "$SERVER_DIR/node_modules/ws" ] && [ -f "$SERVER_DIR/native-host.js" ] \
    && FLUSH_OUT="$(node "$SERVER_DIR/native-host.js" --cli flush --upgrade --port "$TARGET_PORT" 2>/dev/null)"; then
    ZOMBIES_KILLED=$(printf '%s' "$FLUSH_OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const r=JSON.parse(s);process.stdout.write(String(r.killed.length+(r.restarted||[]).length))}catch{process.stdout.write("0")}})')
    # Bridges from before 5.4.0 cannot move onto new files by themselves, so a
    # fresh install restarts them (an IDE reconnects on its next use). From
    # 5.4.0 on, bridges restart themselves and this never applies again.
    OLD_RESTARTED=$(printf '%s' "$FLUSH_OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String((JSON.parse(s).restarted||[]).length))}catch{process.stdout.write("0")}})')
    if [ "${OLD_RESTARTED:-0}" -gt 0 ]; then
        echo -e "${GREEN}✓${NC} Restarted ${OLD_RESTARTED} bridge(s) that were still running old code — reload the AutoDOM MCP server in your IDE if it does not reconnect on its own"
    fi
else
    # First install (no node_modules yet): nothing live can depend on these
    # servers' lock files, so fall back to stopping AutoDOM listeners whose
    # launching parent is gone. Each holder is identified before being
    # signalled — never kill an unrelated process that owns the port.
    while read -r pid; do
        [ -n "$pid" ] || continue
        holder_cmd=$(ps -p "$pid" -o command= 2>/dev/null || true)
        case "$holder_cmd" in
            *autodom*index.js*|*autodom*cli.js*)
                ppid=$(ps -p "$pid" -o ppid= 2>/dev/null | tr -d ' ' || true)
                if [ -z "$ppid" ] || [ "$ppid" = "1" ] || ! kill -0 "$ppid" 2>/dev/null; then
                    kill "$pid" 2>/dev/null && ZOMBIES_KILLED=$((ZOMBIES_KILLED + 1))
                fi
                ;;
            *)
                echo -e "${YELLOW}  ⚠ Port ${TARGET_PORT} held by PID $pid ($(printf '%s' "$holder_cmd" | cut -c1-60)) — not killing it; AutoDOM will use proxy mode${NC}"
                ;;
        esac
    done <<EOF_PIDS
$(lsof -tiTCP:${TARGET_PORT} -sTCP:LISTEN 2>/dev/null || true)
EOF_PIDS
    if [ "$ZOMBIES_KILLED" -gt 0 ]; then
        sleep 1
    fi
    # The server writes its lock under os.tmpdir(), which on macOS is the
    # per-user $TMPDIR, not /tmp. Clear it only once the port is free.
    if ! lsof -tiTCP:${TARGET_PORT} -sTCP:LISTEN >/dev/null 2>&1; then
        LOCK_DIR="$(node -e 'process.stdout.write(require("os").tmpdir())' 2>/dev/null || echo /tmp)"
        rm -f "${LOCK_DIR}/autodom-bridge-${TARGET_PORT}.json" 2>/dev/null || true
    fi
fi

if [ "$ZOMBIES_KILLED" -gt 0 ]; then
    echo -e "${GREEN}✓${NC} Stopped $ZOMBIES_KILLED stale AutoDOM process(es)"
else
    echo -e "${GREEN}✓${NC} No stale AutoDOM processes found"
fi

# ─── Step 3: Install server dependencies ──────────────────────
echo -e "${BLUE}[3/6]${NC} Installing server dependencies..."

cd "$SERVER_DIR"
npm install --silent 2>&1 | tail -1
echo -e "${GREEN}✓${NC} Dependencies installed"

# ─── Step 4: Verify critical dependencies ─────────────────────
echo -e "${BLUE}[4/6]${NC} Verifying critical dependencies..."

MISSING_DEPS=0
for dep in @modelcontextprotocol/server @modelcontextprotocol/client @modelcontextprotocol/node ws zod; do
    if [ ! -d "$SERVER_DIR/node_modules/$dep" ]; then
        echo -e "${RED}  ✗ $dep not found in node_modules${NC}"
        MISSING_DEPS=$((MISSING_DEPS + 1))
    else
        dep_ver=$(node -p "require('$SERVER_DIR/node_modules/$dep/package.json').version" 2>/dev/null || echo "unknown")
        echo -e "${GREEN}  ✓ $dep@$dep_ver${NC}"
    fi
done

if [ "$MISSING_DEPS" -gt 0 ]; then
    echo -e "${YELLOW}  Retrying with clean install...${NC}"
    rm -rf "$SERVER_DIR/node_modules"
    npm install --silent 2>&1 | tail -1
    for dep in @modelcontextprotocol/server @modelcontextprotocol/client @modelcontextprotocol/node ws zod; do
        if [ ! -d "$SERVER_DIR/node_modules/$dep" ]; then
            echo -e "${RED}✗ $dep still missing after clean install. Check your network and try again.${NC}"
            exit 1
        fi
    done
    echo -e "${GREEN}✓${NC} All dependencies resolved after clean install"
else
    echo -e "${GREEN}✓${NC} All critical dependencies verified"
fi

# ─── Step 5: Verify server starts ─────────────────────────────
echo -e "${BLUE}[5/6]${NC} Verifying server..."

# A real MCP handshake via the same driver setup.ps1 uses. The role is not
# pinned: other IDEs' live bridges may legitimately own the port, making
# this instance a proxy — both roles are healthy.
# 20s: a contended port (other IDEs' bridges) runs the bind ladder and proxy
# rounds before autodom_diagnostics can answer — up to the 12s bootstrap wait.
VERIFY_ARGS=("$SCRIPT_DIR/scripts/mcp-selftest.mjs" "$SERVER_PATH" --port "$TARGET_PORT" --timeout 20000)
if ! VERIFY_OUTPUT="$(node "${VERIFY_ARGS[@]}" 2>&1)"; then
    echo -e "${RED}✗ Server failed MCP handshake verification${NC}"
    printf '%s\n' "$VERIFY_OUTPUT"
    exit 1
fi

echo -e "${GREEN}✓${NC} Server verified on port ${TARGET_PORT}"

# ─── Step 6: Configure IDEs ──────────────────────────────────
echo -e "${BLUE}[6/6]${NC} Configuring IDEs..."

CONFIGURED_COUNT=0

configure_jetbrains() {
    # JetBrains stores per-IDE settings under different roots depending
    # on the OS — pick the right one (or fall back to env override).
    local app_support
    if [ -n "${JETBRAINS_CONFIG_DIR:-}" ]; then
        app_support="$JETBRAINS_CONFIG_DIR"
    elif [ "$(uname)" = "Darwin" ]; then
        app_support="$HOME/Library/Application Support/JetBrains"
    else
        # Linux: per-IDE config lives directly under ~/.config/JetBrains/<IDE><ver>/options
        app_support="$HOME/.config/JetBrains"
    fi
    if [ ! -d "$app_support" ]; then
        return
    fi

    local found_any=false
    for dir in "$app_support"/IdeaIC* \
               "$app_support"/IntelliJIdea* \
               "$app_support"/WebStorm* \
               "$app_support"/GoLand* \
               "$app_support"/PyCharm* \
               "$app_support"/PyCharmCE* \
               "$app_support"/PhpStorm* \
               "$app_support"/Rider* \
               "$app_support"/RubyMine* \
               "$app_support"/CLion* \
               "$app_support"/DataGrip* \
               "$app_support"/DataSpell* \
               "$app_support"/AndroidStudio*; do
        if [ ! -d "$dir" ]; then
            continue
        fi

        found_any=true
        local ide_name
        ide_name=$(basename "$dir")
        local options_dir="$dir/options"
        mkdir -p "$options_dir"

        if upsert_jetbrains_config "$options_dir"; then
            echo -e "${GREEN}  ✓ $ide_name${NC} (${SERVER_NAME})"
            CONFIGURED_COUNT=$((CONFIGURED_COUNT + 1))
        else
            echo -e "${YELLOW}  ⚠ Could not update $ide_name — add ${SERVER_NAME} manually${NC}"
        fi
    done

    if [ "$found_any" = false ]; then
        echo -e "${YELLOW}  ⚠ No JetBrains IDE found — skipping${NC}"
    fi
}

configure_copilot_intellij() {
    local copilot_dir="$HOME/.config/github-copilot/intellij"
    if [ ! -d "$copilot_dir" ]; then
        if [ -d "$HOME/.config/github-copilot" ]; then
            mkdir -p "$copilot_dir"
        else
            return
        fi
    fi

    local mcp_file="$copilot_dir/mcp.json"
    if upsert_json_server "$mcp_file" "servers" "copilot"; then
        echo -e "${GREEN}  ✓ Copilot (IntelliJ)${NC} (${SERVER_NAME})"
        CONFIGURED_COUNT=$((CONFIGURED_COUNT + 1))
    else
        echo -e "${YELLOW}  ⚠ Could not update Copilot config — add ${SERVER_NAME} manually${NC}"
    fi
}

configure_vscode() {
    local vscode_dir="$HOME/.vscode"
    if [ ! -d "$vscode_dir" ]; then
        return
    fi

    mkdir -p "$vscode_dir"
    if upsert_json_server "$vscode_dir/mcp.json" "mcpServers" "standard"; then
        echo -e "${GREEN}  ✓ VS Code${NC} (${SERVER_NAME})"
        CONFIGURED_COUNT=$((CONFIGURED_COUNT + 1))
    else
        echo -e "${YELLOW}  ⚠ Could not update VS Code config — add ${SERVER_NAME} manually${NC}"
    fi
}

configure_cursor() {
    local cursor_dir="$HOME/.cursor"
    if [ ! -d "$cursor_dir" ]; then
        return
    fi

    mkdir -p "$cursor_dir"
    if upsert_json_server "$cursor_dir/mcp.json" "mcpServers" "standard"; then
        echo -e "${GREEN}  ✓ Cursor${NC} (${SERVER_NAME})"
        CONFIGURED_COUNT=$((CONFIGURED_COUNT + 1))
    else
        echo -e "${YELLOW}  ⚠ Could not update Cursor config — add ${SERVER_NAME} manually${NC}"
    fi
}

configure_claude() {
    local claude_dir
    if [ "$(uname)" = "Darwin" ]; then
        claude_dir="$HOME/Library/Application Support/Claude"
    else
        claude_dir="$HOME/.config/Claude"
    fi

    if [ ! -d "$claude_dir" ]; then
        return
    fi

    local config_file="$claude_dir/claude_desktop_config.json"
    if upsert_json_server "$config_file" "mcpServers" "standard"; then
        echo -e "${GREEN}  ✓ Claude Desktop${NC} (${SERVER_NAME})"
        CONFIGURED_COUNT=$((CONFIGURED_COUNT + 1))
    else
        echo -e "${YELLOW}  ⚠ Could not update Claude config — add ${SERVER_NAME} manually${NC}"
    fi
}

configure_gemini() {
    local gemini_dir="$HOME/.gemini"
    if [ ! -d "$gemini_dir" ]; then
        return
    fi

    local settings_file="$gemini_dir/settings.json"
    if upsert_json_server "$settings_file" "mcpServers" "standard"; then
        echo -e "${GREEN}  ✓ Gemini CLI${NC} (${SERVER_NAME})"
        CONFIGURED_COUNT=$((CONFIGURED_COUNT + 1))
    else
        echo -e "${YELLOW}  ⚠ Could not update Gemini config — add ${SERVER_NAME} manually${NC}"
    fi
}

configure_jetbrains
configure_copilot_intellij
configure_vscode
configure_cursor
configure_claude
configure_gemini

if [ "$CONFIGURED_COUNT" -eq 0 ]; then
    echo -e "${YELLOW}  ⚠ No supported IDE detected. Configure manually — see INSTALL.md${NC}"
fi

# ─── Bridge helper (native messaging) ─────────────────────────
# Registers com.autodom.bridge so the extension's Bridge check / Fix can
# reap stale AutoDOM servers and start a fresh one on its own — no more
# re-running this script or restarting the browser when the bridge wedges.
echo ""
echo -e "${BLUE}[+]${NC} Registering bridge helper for the extension's Bridge check / Fix..."
NATIVE_HOST_ARGS=(--server-dir "$SERVER_DIR")
if [ -n "$EXTENSION_ID_OVERRIDE" ]; then
    NATIVE_HOST_ARGS+=(--extension-id "$EXTENSION_ID_OVERRIDE")
fi
if node "$SCRIPT_DIR/scripts/native-host-install.mjs" "${NATIVE_HOST_ARGS[@]}" | sed 's/^/  /'; then
    echo -e "${GREEN}✓${NC} Bridge helper registered (restart the browser once so it picks it up)"
else
    echo -e "${YELLOW}  ⚠ Bridge helper not registered — no supported Chromium browser profile found.${NC}"
fi

# Reap orphaned / zombie AutoDOM servers left behind by earlier sessions,
# keeping the live primary and every proxy joined to it.
if FLUSH_OUT="$(node "$SERVER_DIR/native-host.js" --cli flush --upgrade 2>/dev/null)"; then
    FLUSHED=$(printf '%s' "$FLUSH_OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).killed.length))}catch{process.stdout.write("0")}})')
    echo -e "${GREEN}✓${NC} Stale AutoDOM servers reaped: ${FLUSHED}"
fi

# ─── Step 7 (optional): Enroll in Chromium auto-updates ───────
# Browsers sandbox extensions from writing to /Library/Managed Preferences/
# (macOS) or /etc/<browser>/policies/managed/ (Linux), so the extension
# itself cannot opt the machine in to silent auto-updates. We do it here
# in the setup script — with the user's explicit consent — by re-invoking
# enterprise/install.sh through sudo. This is a one-time per machine cost
# and mirrors what the enterprise docs describe in UPDATES.md.

ENTERPRISE_SCRIPT="$SCRIPT_DIR/enterprise/install.sh"

maybe_enroll_auto_update() {
    if [ "$ENABLE_AUTO_UPDATE" = "no" ]; then
        AUTO_UPDATE_ENROLL_SKIPPED_REASON="disabled"
        echo ""
        echo -e "${YELLOW}  ⏭  Skipping silent-install policy enrollment (--no-auto-update).${NC}"
        echo -e "    Re-run later with: ${CYAN}./setup.sh${NC}  (auto-update is the default)"
        return
    fi

    if [ ! -x "$ENTERPRISE_SCRIPT" ] && [ ! -f "$ENTERPRISE_SCRIPT" ]; then
        AUTO_UPDATE_ENROLL_SKIPPED_REASON="missing-enterprise-installer"
        echo ""
        echo -e "${YELLOW}  ⚠ enterprise/install.sh not found — skipping silent-install enrollment.${NC}"
        return
    fi

    case "$(uname -s)" in
        Darwin|Linux) ;;
        *)
            AUTO_UPDATE_ENROLL_SKIPPED_REASON="unsupported-os"
            echo ""
            echo -e "${YELLOW}  ⚠ Silent install via setup.sh is supported on macOS/Linux only.${NC}"
            echo -e "    Windows users: run ${CYAN}enterprise\\install.ps1${NC} from an elevated PowerShell."
            return
            ;;
    esac

    # Resolve the extension ID with a 3-tier fallback chain so that the
    # default flow is fully zero-touch (no prompts, no env vars, no flags):
    #   1. --extension-id CLI arg  (forks / private re-signs)
    #   2. AUTODOM_EXTENSION_ID env var
    #   3. DEFAULT_EXTENSION_ID hardcoded above (the canonical published ID)
    local ext_id="${EXTENSION_ID_OVERRIDE:-${AUTODOM_EXTENSION_ID:-$DEFAULT_EXTENSION_ID}}"

    if ! [[ "$ext_id" =~ ^[a-p]{32}$ ]]; then
        AUTO_UPDATE_ENROLL_SKIPPED_REASON="invalid-extension-id"
        echo ""
        echo -e "${RED}  ✗ Invalid extension ID '$ext_id' — must be 32 lowercase a–p chars.${NC}"
        echo -e "    Skipping silent-install enrollment."
        return
    fi

    if ! command -v sudo >/dev/null 2>&1; then
        AUTO_UPDATE_ENROLL_SKIPPED_REASON="sudo-unavailable"
        echo ""
        echo -e "${YELLOW}  ⚠ sudo not available — cannot write managed-policy file.${NC}"
        echo -e "    Run as root manually: ${CYAN}AUTODOM_EXTENSION_ID=$ext_id $ENTERPRISE_SCRIPT${NC}"
        return
    fi

    echo ""
    echo -e "${BLUE}[7/7]${NC} Enrolling silent Chromium auto-install + auto-update..."
    echo -e "        Writing managed-policy file (sudo prompts ${BOLD}once${NC}, then proceeds unattended)."

    # Pre-acquire sudo so the user sees a single password prompt up front
    # rather than mid-script. -v just refreshes the cached credentials —
    # ideal when the user already has a valid sudo timestamp.
    if ! sudo -p "  [sudo] password for AutoDOM silent-install: " -v 2>/dev/null; then
        AUTO_UPDATE_ENROLL_SKIPPED_REASON="sudo-denied"
        echo ""
        echo -e "${YELLOW}  ⚠ Could not acquire sudo (no TTY, denied, or no permission).${NC}"
        echo -e "    Run later as root: ${CYAN}sudo AUTODOM_EXTENSION_ID=$ext_id $ENTERPRISE_SCRIPT${NC}"
        return
    fi

    # -n: never prompt again. The credentials are guaranteed cached now.
    if AUTODOM_EXTENSION_ID="$ext_id" sudo -n -E bash "$ENTERPRISE_SCRIPT" >/dev/null 2>&1; then
        AUTO_UPDATE_ENROLLED="yes"
        AUTO_UPDATE_ENROLL_SKIPPED_REASON=""
        echo -e "${GREEN}✓${NC} Managed-policy files installed and verified."
        echo -e "  ${BOLD}Restart Chrome / Edge / Brave${NC}, then confirm ExtensionSettings"
        echo -e "  on the browser policy page before expecting managed updates."
    else
        AUTO_UPDATE_ENROLL_SKIPPED_REASON="enterprise-installer-failed"
        # Re-run with output visible so the user can see what failed.
        echo -e "${RED}✗${NC} enterprise/install.sh failed. Re-running with full output:"
        AUTODOM_EXTENSION_ID="$ext_id" sudo -n -E bash "$ENTERPRISE_SCRIPT" || true
        echo -e "    Recover with: ${CYAN}sudo AUTODOM_EXTENSION_ID=$ext_id $ENTERPRISE_SCRIPT${NC}"
    fi
}

maybe_enroll_auto_update

MCP_CONFIG="$(print_mcp_config_json "mcpServers" "standard")"

echo ""
echo -e "${CYAN}══════════════════════════════════════════════════════════${NC}"
echo -e "${GREEN}${BOLD}  ✅ AutoDOM Setup Complete!${NC}"
echo -e "${CYAN}══════════════════════════════════════════════════════════${NC}"
echo ""
echo -e "  ${BOLD}Configured target:${NC}"
echo -e "  • Name: ${CYAN}$SERVER_NAME${NC}"
echo -e "  • Port: ${CYAN}$TARGET_PORT${NC}"
echo ""

if [ "$ENABLE_AUTO_UPDATE" = "no" ]; then
    echo -e "  ${BOLD}Manual extension install (auto-update was skipped):${NC}"
    echo ""
    echo -e "  1. Open ${CYAN}chrome://extensions${NC}"
    echo -e "  2. Enable ${BOLD}Developer mode${NC} (top-right)"
    echo -e "  3. Click ${BOLD}Load unpacked${NC} → select ${CYAN}$EXTENSION_DIR${NC}"
    echo ""
elif [ "$AUTO_UPDATE_ENROLLED" = "yes" ]; then
    echo -e "  ${BOLD}Browser extension:${NC}"
    echo -e "  ${GREEN}✓ Policy files installed for Chrome/Edge and best-effort Brave.${NC}"
    echo -e "    ${BOLD}Restart the browser${NC} and verify ExtensionSettings on its policy page."
    echo -e "    Arc/Ulaa/other browsers need the unpacked/manual path unless vendor"
    echo -e "    policy support is verified separately."
    echo ""
else
    echo -e "  ${BOLD}Browser extension auto-update:${NC}"
    echo -e "  ${YELLOW}⚠ Managed-policy enrollment did not complete (${AUTO_UPDATE_ENROLL_SKIPPED_REASON:-unknown}).${NC}"
    echo -e "    Auto-update requires the policy installer; do not use Load unpacked for users."
    echo -e "    Run later: ${CYAN}sudo AUTODOM_EXTENSION_ID=$DEFAULT_EXTENSION_ID $ENTERPRISE_SCRIPT${NC}"
    echo ""
fi

echo -e "  ${BOLD}Server path (for manual IDE config):${NC}"
echo -e "  ${CYAN}$SERVER_PATH${NC}"
echo ""
echo -e "  ${BOLD}JSON snippet:${NC}"
echo "$MCP_CONFIG"
echo ""
echo -e "  ${BOLD}Then:${NC}"
echo -e "  • ${BOLD}Restart your IDE${NC} so it picks up the new MCP config"
echo -e "  • The extension links by itself: the browser popup shows ${BOLD}Ready${NC}"
echo ""
echo -e "  ${YELLOW}Troubleshooting?${NC} See ${CYAN}INSTALL.md${NC} or ${CYAN}README.md${NC}"
echo ""
echo -e "  ${BOLD}AutoDOM now installs with npm and updates itself:${NC}"
echo -e "      ${CYAN}npm install -g @aswincodes/autodom && autodom setup${NC}"
echo -e "  It asks before changing your IDE settings and keeps a backup. Your clone is left as it is."
echo ""
