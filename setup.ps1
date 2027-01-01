# AutoDOM from a clone or a share bundle (Windows): installs what the server needs, tests that it
# starts, and then asks what to set up, as `autodom setup` does (server/setup). An npm install needs no
# script: npm install -g @aswincodes/autodom, then autodom setup
#
#   powershell -ExecutionPolicy Bypass -File .\setup.ps1

# PositionalBinding off: or --browsers would be taken for the name.
[CmdletBinding(PositionalBinding = $false)]
param(
    [string]$Name,
    [int]$Port = 0,
    [string]$ExtensionId,
    [switch]$CompanyPolicy,
    [switch]$NoAutoUpdate,
    [switch]$Help,
    # Everything else goes to setup itself, such as --browsers chrome,firefox --yes
    [Parameter(ValueFromRemainingArguments = $true)]
    [object[]]$Rest = @()
)

$ErrorActionPreference = "Stop"

function Write-Ok($msg)   { Write-Host "[OK] $msg" -ForegroundColor Green }
function Write-Warn($msg) { Write-Host "[!]  $msg" -ForegroundColor Yellow }
function Write-Fail($msg) { Write-Host "[X]  $msg" -ForegroundColor Red }

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Definition
$ServerDir = Join-Path $ScriptDir "server"
$TestPort = 9876
$PolicyId = "kpjdffgogiajnkajnjneiboaincnaokf" # of every official release
$Setup = Join-Path $ServerDir "setup\cli.js"

# PowerShell makes a list of chrome,firefox: setup wants it with the comma again.
$SetupArgs = @($Rest | ForEach-Object { if ($_ -is [array]) { $_ -join "," } else { "$_" } })
# --port and --extension-id are needed here too.
for ($i = 0; $i -lt $SetupArgs.Count; $i++) {
    $option, $value = $SetupArgs[$i] -split "=", 2
    if ($null -eq $value -and $i + 1 -lt $SetupArgs.Count) { $value = $SetupArgs[$i + 1] }
    if ($option -eq "--port" -and $value -match '^\d{1,5}$' -and $Port -eq 0) { $TestPort = [int]$value }
    if ($option -eq "--extension-id" -and $value -match '^[a-p]{32}$') { $PolicyId = $value }
}
if ($Name) { $SetupArgs += @("--name", $Name) }
if ($Port -ne 0) { $SetupArgs += @("--port", "$Port"); $TestPort = $Port }
if ($ExtensionId) {
    if ($ExtensionId -notmatch '^[a-p]{32}$') {
        Write-Fail "Invalid extension ID '$ExtensionId': it has 32 letters from a to p"
        exit 3
    }
    $SetupArgs += @("--extension-id", $ExtensionId)
    $PolicyId = $ExtensionId
}
if ($NoAutoUpdate) { Write-Warn "-NoAutoUpdate does nothing any more. The browser policy is only installed with -CompanyPolicy." }

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Fail "Node.js not found. Install v20.19+, v22.12+ or v23+ from https://nodejs.org"
    exit 1
}
$parts = (& node -v).TrimStart('v').Split('.')
$major = [int]$parts[0]
$minor = [int]$parts[1]
if (-not (($major -eq 20 -and $minor -ge 19) -or ($major -eq 22 -and $minor -ge 12) -or $major -ge 23)) {
    Write-Fail "Node.js v20.19+, v22.12+ or v23+ is needed (found $(& node -v))"
    exit 1
}

if ($Help) {
    Write-Host @"
Usage: powershell -ExecutionPolicy Bypass -File .\setup.ps1 [-Name <name>] [-Port <port>] [-ExtensionId <id>] [-CompanyPolicy] [options of setup]

Installs the server's packages, tests the server, then asks which browsers, AI tools and
skill files to set up.

  -CompanyPolicy   also install the extension by browser policy, for this whole computer. Asks
                   for administrator rights. Chrome and Edge, best-effort Brave; Arc/Ulaa and
                   other browsers need the steps that setup shows.
  -NoAutoUpdate    does nothing any more: the policy is only installed with -CompanyPolicy

Everything else goes to setup itself:

"@
    & node $Setup --help
    exit $LASTEXITCODE
}

# These only show or take out: nothing is installed for them.
if ($SetupArgs | Where-Object { @("--dry-run", "--status", "--uninstall", "--firefox") -contains $_ }) {
    if ($CompanyPolicy) {
        Write-Fail "-CompanyPolicy does not go with --dry-run, --status, --uninstall or --firefox"
        exit 3
    }
    & node $Setup @SetupArgs
    exit $LASTEXITCODE
}

# Before anything is installed: are the options right, and is there a terminal to ask in, or --yes?
& node $Setup --check @SetupArgs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# What a program writes to stderr must not stop the script: the exit codes decide.
$ErrorActionPreference = "Continue"

Write-Host "Installing the server's packages..."
Push-Location $ServerDir
$npmOutput = & npm install --silent --no-audit --no-fund 2>&1
$npmCode = $LASTEXITCODE
Pop-Location
if ($npmCode -ne 0) {
    Write-Fail "npm install failed in $ServerDir"
    $npmOutput | ForEach-Object { Write-Host "$_" }
    exit 1
}
Write-Ok "Packages installed"

# A real MCP handshake. Another AutoDOM server may hold the port: this one joins it, which is fine.
Write-Host "Testing the server..."
$testOutput = & node (Join-Path $ScriptDir "scripts\mcp-selftest.mjs") (Join-Path $ServerDir "index.js") --port "$TestPort" --timeout 20000 2>&1
if ($LASTEXITCODE -ne 0) {
    Write-Fail "The server does not answer"
    $testOutput | ForEach-Object { Write-Host "$_" }
    exit 1
}
Write-Ok "The server answers on port $TestPort"

if ($CompanyPolicy) {
    $installer = Join-Path $ScriptDir "enterprise\install.ps1"
    Write-Host "Installing the browser policy. Windows asks for administrator rights."
    try {
        $policyProcess = Start-Process powershell.exe `
            -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$installer`"", '-ExtensionId', $PolicyId) `
            -Verb RunAs -Wait -PassThru -ErrorAction Stop
        if ($policyProcess.ExitCode -ne 0) { throw "enterprise\install.ps1 exited with code $($policyProcess.ExitCode)" }
        Write-Ok "Policy files installed. Restart the browser, then look for ExtensionSettings on its policy page"
    } catch {
        Write-Warn "The policy was not installed: $_"
        Write-Host "     Later, in an elevated PowerShell: powershell -ExecutionPolicy Bypass -File `"$installer`" -ExtensionId $PolicyId"
    }
}

Write-Host ""
& node $Setup @SetupArgs
exit $LASTEXITCODE
