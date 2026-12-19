# ══════════════════════════════════════════════════════════════
#  AutoDOM — Windows One-Click Setup (PowerShell)
#  Mirrors setup.sh: installs server deps, kills stale listeners,
#  configures every IDE it can detect, and prints next steps for
#  loading the browser extension.
#
#  Run from an elevated *or* normal PowerShell:
#      powershell -ExecutionPolicy Bypass -File .\setup.ps1
#      .\setup.ps1 -Name autodom-firefox -Port 9877
# ══════════════════════════════════════════════════════════════

[CmdletBinding()]
param(
    [string]$Name = "autodom",
    [int]$Port = 9876,
    [switch]$NoAutoUpdate,
    [string]$ExtensionId = "kpjdffgogiajnkajnjneiboaincnaokf",
    [switch]$Help
)

$ErrorActionPreference = "Stop"

# AutoDOM's published extension ID. The default for $ExtensionId above is
# the canonical signed-release ID, baked into extension/manifest.json.
# Override only when running a self-signed fork.

function Write-Step($msg)    { Write-Host "[*] $msg" -ForegroundColor Cyan }
function Write-Ok($msg)      { Write-Host "  [OK] $msg" -ForegroundColor Green }
function Write-Warn($msg)    { Write-Host "  [!]  $msg" -ForegroundColor Yellow }
function Write-Fail($msg)    { Write-Host "  [X]  $msg" -ForegroundColor Red }

if ($Help) {
    @"
Usage: setup.ps1 [-Name <server-name>] [-Port <port>]

Examples:
  .\setup.ps1
  .\setup.ps1 -Name autodom-firefox -Port 9877
  .\setup.ps1 -Name autodom-edge     -Port 9878

Options:
  -Name   MCP server name registered with each IDE (default: autodom)
  -Port   WebSocket port for this browser target  (default: 9876)
  -Help   Show this help
"@
    exit 0
}

if ($Port -lt 1024 -or $Port -gt 65535) {
    Write-Fail "Port must be between 1024 and 65535 (got $Port)"
    exit 1
}
if ($Name -notmatch '^[A-Za-z0-9._-]+$') {
    Write-Fail "Name may only contain letters, numbers, dot, underscore, dash"
    exit 1
}

$ScriptDir   = Split-Path -Parent $MyInvocation.MyCommand.Definition
$ServerDir   = Join-Path $ScriptDir "server"
$ExtDir      = Join-Path $ScriptDir "extension"
$ServerPath  = Join-Path $ServerDir "index.js"
$DefaultPort = 9876

if (-not (Test-Path $ServerPath)) {
    Write-Fail "server/index.js not found at $ServerPath"
    exit 1
}

Write-Host ""
Write-Host "================================================" -ForegroundColor Cyan
Write-Host "  AutoDOM Setup (Windows)" -ForegroundColor White
Write-Host "================================================" -ForegroundColor Cyan
Write-Host "  Server name : $Name"   -ForegroundColor White
Write-Host "  WS port     : $Port"   -ForegroundColor White
Write-Host ""

# ── 1. Node.js check ─────────────────────────────────────────
Write-Step "Checking Node.js..."
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    Write-Fail "Node.js not found. Install v20.19+, v22.12+, or v23+ from https://nodejs.org"
    exit 1
}
$nodeVer = (& node -v).TrimStart('v')
$nodeParts = $nodeVer.Split('.')
$majorVer = [int]$nodeParts[0]
$minorVer = [int]$nodeParts[1]
$supportedNode = (($majorVer -eq 20 -and $minorVer -ge 19) -or
                  ($majorVer -eq 22 -and $minorVer -ge 12) -or
                  $majorVer -ge 23)
if (-not $supportedNode) {
    Write-Fail "Node.js v20.19+, v22.12+, or v23+ required (found v$nodeVer)"
    exit 1
}
Write-Ok "node v$nodeVer"

# ── 2. Kill stale listeners on the target port ───────────────
Write-Step "Cleaning up stale listeners on port $Port..."
$killed = 0
$foreignHolder = $false
try {
    $conns = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
    foreach ($c in $conns) {
        # Identify the holder before signalling it. Killing an unrelated
        # user process that happens to own the port is far worse than
        # letting AutoDOM fall back to proxy mode.
        $cmdLine = ""
        try {
            $procInfo = Get-CimInstance Win32_Process -Filter "ProcessId=$($c.OwningProcess)" -ErrorAction Stop
            $cmdLine = "$($procInfo.CommandLine)"
        } catch { }
        if ($cmdLine -like "*autodom*index.js*" -or $cmdLine -like "*autodom*cli.js*") {
            try {
                Stop-Process -Id $c.OwningProcess -Force -ErrorAction Stop
                $killed++
            } catch { }
        } else {
            $foreignHolder = $true
            Write-Warn "Port $Port held by PID $($c.OwningProcess) — not killing it; AutoDOM will use proxy mode"
        }
    }
} catch { }
# Only clear the lock file once the holder is actually gone: deleting a
# live primary's lock file strands its auth token and every secondary
# then fails the proxy handshake.
if (-not $foreignHolder) {
    $stillListening = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
    if (-not $stillListening) {
        $lockFile = Join-Path $env:TEMP "autodom-bridge-$Port.json"
        Remove-Item $lockFile -Force -ErrorAction SilentlyContinue
    }
}
if ($killed -gt 0) { Write-Ok "Killed $killed stale process(es)" }
else                { Write-Ok "No stale listeners found" }

# ── 3. npm install ───────────────────────────────────────────
Write-Step "Installing server dependencies..."
Push-Location $ServerDir
try {
    & npm install --silent 2>&1 | Out-Null
    Write-Ok "Dependencies installed"
} catch {
    Write-Fail "npm install failed: $_"
    Pop-Location
    exit 1
}

# ── 4. Verify critical deps ──────────────────────────────────
Write-Step "Verifying critical dependencies..."
$missing = @()
foreach ($dep in @("@modelcontextprotocol/server","@modelcontextprotocol/client","@modelcontextprotocol/node","ws","zod")) {
    $depDir = Join-Path $ServerDir "node_modules\$dep"
    if (-not (Test-Path $depDir)) {
        $missing += $dep
        Write-Fail "$dep not found in node_modules"
    } else {
        $verJson = Get-Content (Join-Path $depDir "package.json") -Raw | ConvertFrom-Json
        Write-Ok "$dep@$($verJson.version)"
    }
}
if ($missing.Count -gt 0) {
    Write-Warn "Retrying with clean install..."
    Remove-Item -Recurse -Force (Join-Path $ServerDir "node_modules") -ErrorAction SilentlyContinue
    & npm install --silent 2>&1 | Out-Null
    foreach ($dep in $missing) {
        if (-not (Test-Path (Join-Path $ServerDir "node_modules\$dep"))) {
            Write-Fail "$dep still missing — check network and retry"
            Pop-Location
            exit 1
        }
    }
    Write-Ok "All dependencies resolved"
}
Pop-Location

# ── 5. Verify server starts ──────────────────────────────────
# A real MCP handshake, not a grep of the startup banner. The old check
# fed the server invalid JSON-RPC and matched its stderr text — including
# the proxy-mode line, so it reported success even when the verified
# instance never became primary, and it broke whenever wording changed.
Write-Step "Verifying server..."
$selfTest = Join-Path $ScriptDir "scripts\mcp-selftest.mjs"
$selfTestArgs = @($selfTest, $ServerPath, "--port", "$Port", "--timeout", "20000")
if (-not $foreignHolder) { $selfTestArgs += @("--expect-role", "primary") }
$verifyOut = ""
try {
    $verifyOut = & node @selfTestArgs 2>&1
} catch {
    $verifyOut = "$_"
}
if ($LASTEXITCODE -ne 0) {
    Write-Fail "Server failed MCP handshake verification"
    Write-Host $verifyOut
    exit 1
}
Write-Ok "Server verified on port $Port"

# ── 6. Configure IDEs ────────────────────────────────────────
Write-Step "Configuring IDEs..."
$Configured = 0

function Build-McpEntry($schema) {
    $args = @($ServerPath)
    if ($Port -ne $DefaultPort) { $args += @("--port","$Port") }
    if ($schema -eq "copilot") {
        return @{ type = "stdio"; command = "node"; args = $args }
    } else {
        return @{ command = "node"; args = $args }
    }
}

function Upsert-JsonServer($file, $rootKey, $schema) {
    try {
        $cfg = @{}
        if (Test-Path $file) {
            $raw = Get-Content $file -Raw
            if ($raw.Trim()) {
                $cfg = $raw | ConvertFrom-Json -AsHashtable
                if (-not $cfg) { $cfg = @{} }
            }
        }
        if (-not $cfg.ContainsKey($rootKey) -or -not ($cfg[$rootKey] -is [hashtable])) {
            $cfg[$rootKey] = @{}
        }
        $cfg[$rootKey][$Name] = Build-McpEntry $schema
        $dir = Split-Path -Parent $file
        if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
        $cfg | ConvertTo-Json -Depth 10 | Set-Content -Path $file -Encoding UTF8
        return $true
    } catch {
        Write-Warn "Could not update $file — $_"
        return $false
    }
}

# VS Code (user-level mcp.json)
$vscodeFile = Join-Path $env:USERPROFILE ".vscode\mcp.json"
if (Test-Path (Split-Path -Parent $vscodeFile)) {
    if (Upsert-JsonServer $vscodeFile "mcpServers" "standard") {
        Write-Ok "VS Code ($Name)"
        $Configured++
    }
}

# Cursor
$cursorFile = Join-Path $env:USERPROFILE ".cursor\mcp.json"
if (Test-Path (Split-Path -Parent $cursorFile)) {
    if (Upsert-JsonServer $cursorFile "mcpServers" "standard") {
        Write-Ok "Cursor ($Name)"
        $Configured++
    }
}

# Copilot for IntelliJ
$copilotFile = Join-Path $env:USERPROFILE ".config\github-copilot\intellij\mcp.json"
if (Test-Path (Split-Path -Parent (Split-Path -Parent $copilotFile))) {
    $copilotDir = Split-Path -Parent $copilotFile
    if (-not (Test-Path $copilotDir)) { New-Item -ItemType Directory -Path $copilotDir -Force | Out-Null }
    if (Upsert-JsonServer $copilotFile "servers" "copilot") {
        Write-Ok "Copilot for IntelliJ ($Name)"
        $Configured++
    }
}

# JetBrains AI Assistant. This branch used to be missing entirely, so
# Windows IntelliJ users got zero configuration from this installer. The
# XML upsert lives in scripts/jetbrains-mcp-upsert.mjs, shared with setup.sh.
$jetbrainsRoot = Join-Path $env:APPDATA "JetBrains"
if (Test-Path $jetbrainsRoot) {
    $upsertScript = Join-Path $ScriptDir "scripts\jetbrains-mcp-upsert.mjs"
    $ideDirs = Get-ChildItem -Path $jetbrainsRoot -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^(IntelliJIdea|IdeaIC|PyCharm|WebStorm|GoLand|CLion|RubyMine|PhpStorm|Rider|DataGrip|RustRover|AndroidStudio)' }
    foreach ($ide in $ideDirs) {
        $optionsDir = Join-Path $ide.FullName "options"
        $upsertArgs = @($upsertScript, "--options-dir", $optionsDir, "--name", $Name, "--arg", $ServerPath)
        if ($Port -ne $DefaultPort) { $upsertArgs += @("--arg", "--port", "--arg", "$Port") }
        $upsertOut = & node @upsertArgs 2>&1
        if ($LASTEXITCODE -eq 0) {
            Write-Ok "$($ide.Name) ($Name)"
            $Configured++
        } else {
            Write-Warn "Could not update $($ide.Name) — $upsertOut"
        }
    }
}

# Claude Desktop
$claudeFile = Join-Path $env:APPDATA "Claude\claude_desktop_config.json"
if (Test-Path (Split-Path -Parent $claudeFile)) {
    if (Upsert-JsonServer $claudeFile "mcpServers" "standard") {
        Write-Ok "Claude Desktop ($Name)"
        $Configured++
    }
}

# Gemini CLI
$geminiFile = Join-Path $env:USERPROFILE ".gemini\settings.json"
if (Test-Path (Split-Path -Parent $geminiFile)) {
    if (Upsert-JsonServer $geminiFile "mcpServers" "standard") {
        Write-Ok "Gemini CLI ($Name)"
        $Configured++
    }
}

if ($Configured -eq 0) {
    Write-Warn "No supported IDE detected. Configure manually — see INSTALL.md."
}

# ── Bridge helper (native messaging) ─────────────────────────
# Registers com.autodom.bridge (HKCU, no admin) so the extension's Bridge
# check / Fix can reap stale AutoDOM servers and start a fresh one itself.
Write-Step "Registering bridge helper for the extension's Bridge check / Fix..."
$nativeInstaller = Join-Path $ScriptDir "scripts\native-host-install.mjs"
$nativeArgs = @($nativeInstaller, "--server-dir", $ServerDir)
if ($ExtensionId -and $ExtensionId -ne "kpjdffgogiajnkajnjneiboaincnaokf") {
    $nativeArgs += @("--extension-id", $ExtensionId)
}
& node @nativeArgs | ForEach-Object { Write-Host "  $_" }
if ($LASTEXITCODE -eq 0) {
    Write-Ok "Bridge helper registered (restart the browser once so it picks it up)"
} else {
    Write-Warn "Bridge helper not registered — no supported Chromium browser found."
}
# Reap orphaned / zombie AutoDOM servers, keeping the live primary and its proxies.
try {
    $flush = & node (Join-Path $ServerDir "native-host.js") --cli flush --upgrade 2>$null | Out-String | ConvertFrom-Json
    Write-Ok "Stale AutoDOM servers reaped: $($flush.killed.Count)"
} catch { }

# ── 7. Silent extension install (zero-touch, default ON) ─────
$AutoUpdateEnrolled = $false
if ($NoAutoUpdate) {
    Write-Warn "Skipping silent-install policy enrollment (-NoAutoUpdate)."
} else {
    $entInstaller = Join-Path $ScriptDir "enterprise\install.ps1"
    if (-not (Test-Path $entInstaller)) {
        Write-Warn "enterprise\install.ps1 not found — skipping silent extension install."
    } elseif ($ExtensionId -notmatch '^[a-p]{32}$') {
        Write-Fail "Invalid -ExtensionId '$ExtensionId' — must be 32 lowercase a-p chars."
    } else {
        Write-Step "Enrolling silent Chromium auto-install + auto-update..."

        $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

        if ($isAdmin) {
            try {
                & powershell -NoProfile -ExecutionPolicy Bypass -File $entInstaller -ExtensionId $ExtensionId
                if ($LASTEXITCODE -ne 0) {
                    throw "enterprise\install.ps1 exited with code $LASTEXITCODE"
                }
                Write-Ok "Managed-policy files installed and verified."
                $AutoUpdateEnrolled = $true
            } catch {
                Write-Fail "enterprise\install.ps1 failed: $_"
            }
        } else {
            # Auto-elevate via UAC. The user gets ONE consent dialog and the
            # rest is unattended. We pass the extension ID as a one-shot env
            # var inside the elevated session, then close it.
            Write-Host "  Triggering UAC prompt to install machine-wide policy (one click)..." -ForegroundColor White
            $cmd = "`$env:AUTODOM_EXTENSION_ID='$ExtensionId'; & '$entInstaller'"
            try {
                $policyProcess = Start-Process powershell.exe `
                    -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-Command',$cmd) `
                    -Verb RunAs `
                    -Wait `
                    -PassThru `
                    -WindowStyle Hidden
                if ($policyProcess.ExitCode -ne 0) {
                    throw "enterprise\install.ps1 exited with code $($policyProcess.ExitCode)"
                }
                Write-Ok "Managed-policy files installed and verified."
                $AutoUpdateEnrolled = $true
            } catch {
                Write-Warn "UAC was declined or elevation failed — extension will not auto-install."
                Write-Host "  Recover later from an elevated PowerShell:" -ForegroundColor Yellow
                Write-Host "    `$env:AUTODOM_EXTENSION_ID='$ExtensionId'" -ForegroundColor Cyan
                Write-Host "    powershell -ExecutionPolicy Bypass -File `"$entInstaller`"" -ForegroundColor Cyan
            }
        }
    }
}

Write-Host ""
Write-Host "================================================" -ForegroundColor Cyan
Write-Host "  AutoDOM Setup Complete!" -ForegroundColor Green
Write-Host "================================================" -ForegroundColor Cyan
Write-Host ""

if ($AutoUpdateEnrolled) {
    Write-Host "  Browser extension:" -ForegroundColor White
    Write-Host "    Policy files are installed for Chrome/Edge and best-effort Brave." -ForegroundColor Green
    Write-Host "    Restart the browser and confirm ExtensionSettings on its policy page." -ForegroundColor Green
    Write-Host "    Arc/Ulaa/other browsers require the unpacked/manual path unless" -ForegroundColor Yellow
    Write-Host "    their vendor policy support is verified separately." -ForegroundColor Yellow
} else {
    Write-Host "  Manual extension install:" -ForegroundColor White
    Write-Host "    1. Open chrome://extensions"
    Write-Host "    2. Enable 'Developer mode' (top-right)"
    Write-Host "    3. Click 'Load unpacked'"
    Write-Host "    4. Select: $ExtDir"
}
Write-Host ""
Write-Host "  Manual MCP config snippet:" -ForegroundColor White
$snippet = @{ mcpServers = @{ "$Name" = (Build-McpEntry "standard") } } | ConvertTo-Json -Depth 10
Write-Host $snippet
Write-Host ""
Write-Host "  Then restart your IDE so it picks up the new MCP config." -ForegroundColor White
Write-Host "  The extension links by itself: the browser popup shows Ready." -ForegroundColor White
Write-Host "  Troubleshooting: see INSTALL.md or README.md"
Write-Host ""
Write-Host "  AutoDOM now installs with npm and updates itself. Run these two commands, one after the other:" -ForegroundColor White
Write-Host "      npm install -g @aswincodes/autodom" -ForegroundColor Cyan
Write-Host "      autodom setup" -ForegroundColor Cyan
Write-Host "  It asks before changing your IDE settings and keeps a backup. Your clone is left as it is."
Write-Host ""
