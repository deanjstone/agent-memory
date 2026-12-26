<#
.SYNOPSIS
  Point the Windows Claude Code `claude-memory` MCP entry at the Cloudflare
  Worker (D1/Vectorize) — the Windows counterpart of `deploy.sh fetch-install`'s
  Worker cutover switch (argus#704, argus#875, argus#817).

.DESCRIPTION
  Reads the Bitwarden Secrets Manager secret `MEMORY_MCP_WORKER_TOKEN` (project
  `personal-machine-secrets`) and writes it into the `claude-memory` entry of the user-scope
  Claude Code config (%USERPROFILE%\.claude.json). Handles both entry shapes:

    http   (what the Windows machine has) sets headers.Authorization to
           "Bearer <token>" and url to the Worker's /mcp endpoint.
    stdio  sets env.MEMORY_WORKER_URL and env.MEMORY_WORKER_TOKEN, the pair
           src/services/backendSelection.ts reads (both or neither).

  The token is never printed. The first change saves the entry as it was to
  <ConfigPath>.claude-memory.before-worker.json; -Remove puts it back (or, for a
  stdio entry with no saved copy, deletes the two env keys). Re-running when the
  config is already right changes nothing and keeps the saved copy.

  Token source (-TokenSource): `Bws` runs `bws` (needs BWS_ACCESS_TOKEN set);
  `Wsl` runs bws inside WSL2 with ~/.bws_token and returns only the one token;
  `Auto` (default) uses `bws` when it is on PATH and WSL2 otherwise.

  Close Claude Code first: it rewrites .claude.json while running and can undo
  the edit. Restart it afterwards, then smoke test memory_recall and memory_search.

.PARAMETER DryRun
  Fetch the token, report what would change (token redacted), write nothing.

.PARAMETER Remove
  Roll back: restore the entry saved by the first install.

.EXAMPLE
  pwsh -NoProfile -ExecutionPolicy Bypass -File fetch-install.ps1 -DryRun
#>
[CmdletBinding()]
param(
  [switch]$DryRun,
  [switch]$Remove,
  [string]$ConfigPath = (Join-Path $HOME '.claude.json'),
  [string]$BwsPath = 'bws',
  [ValidateSet('Auto', 'Bws', 'Wsl')]
  [string]$TokenSource = 'Auto',
  [string]$ServerName = 'claude-memory',
  [string]$WorkerBaseUrl = ''
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$SecretKey = 'MEMORY_MCP_WORKER_TOKEN'
$BackupPath = "$ConfigPath.$ServerName.before-worker.json"

function Write-Step([string]$Message) { Write-Host ''; Write-Host "> $Message" }
function Write-Ok([string]$Message) { Write-Host "  ok  $Message" }
function Write-Warn([string]$Message) { Write-Host "  !!  $Message" }
function Stop-Script([string]$Message) {
  [Console]::Error.WriteLine("x $Message")
  exit 1
}

# Reduces the secrets Manager answer to the one token, or stops. The values array
# holds every secret whose key matches, so absent, duplicated and blank are all
# decided in one place whichever source produced it.
function Select-Token([object[]]$Values) {
  if ($Values.Count -eq 0) { Stop-Script "No $SecretKey secret in Secrets Manager (project personal-machine-secrets) - nothing to point Windows at." }
  if ($Values.Count -gt 1) { Stop-Script "More than one $SecretKey secret - remove the extra." }
  $token = ([string]$Values[0]).Trim()
  if (-not $token) { Stop-Script "$SecretKey is blank - nothing to point Windows at." }
  return $token
}

function Get-TokenViaBws {
  if (-not $env:BWS_ACCESS_TOKEN) { Stop-Script 'BWS_ACCESS_TOKEN is not set (needed by bws). Use -TokenSource Wsl to fetch through WSL2 instead.' }
  $global:LASTEXITCODE = 0
  $lines = & $BwsPath secret list -o json
  if ($LASTEXITCODE) { Stop-Script "bws secret list failed (exit $LASTEXITCODE)." }
  $secrets = ($lines -join "`n") | ConvertFrom-Json
  return Select-Token @($secrets | Where-Object { $_.key -eq $SecretKey } | ForEach-Object { $_.value })
}

# Runs bws where it is installed and logged in. Only the matching values come
# back across the boundary, as a JSON array, never the whole secret list.
function Get-TokenViaWsl {
  if (-not (Get-Command wsl.exe -ErrorAction SilentlyContinue)) { Stop-Script 'Neither bws nor wsl.exe is available to fetch the token.' }
  $remote = 'export PATH="$HOME/.local/bin:$PATH"; set -a; . "$HOME/.bws_token"; set +a; ' +
    "bws secret list -o json | jq -c --arg k $SecretKey '[.[] | select(.key == `$k) | .value]'"
  $global:LASTEXITCODE = 0
  $answer = & wsl.exe -e bash -c $remote
  if ($LASTEXITCODE) { Stop-Script "Fetching $SecretKey through WSL2 failed (exit $LASTEXITCODE)." }
  return Select-Token @(($answer -join "`n") | ConvertFrom-Json)
}

# The Worker URL is private, so it comes from the config repo's link registry through WSL2,
# unless -WorkerBaseUrl supplies it (a test or preview).
function Resolve-WorkerBaseUrl {
  if ($WorkerBaseUrl) { return $WorkerBaseUrl.TrimEnd('/') }
  if (-not (Get-Command wsl.exe -ErrorAction SilentlyContinue)) { Stop-Script 'No -WorkerBaseUrl and wsl.exe is unavailable to read the link registry.' }
  $remote = 'for d in "$HOME/repos/config/scripts/links.sh" "$HOME/repos/argus-config/scripts/links.sh"; do [ -f "$d" ] && { bash "$d" mcp memory; exit $?; }; done; exit 1'
  $global:LASTEXITCODE = 0
  $answer = & wsl.exe -e bash -c $remote
  if ($LASTEXITCODE) { Stop-Script "Resolving the Worker URL through WSL2 failed (exit $LASTEXITCODE)." }
  $url = ($answer -join "`n").Trim()
  if ($url -notmatch '^(https://[^/]+)') { Stop-Script 'The link registry returned no https origin for memory.' }
  return $Matches[1]
}

function Get-WorkerToken {
  $source = $TokenSource
  if ($source -eq 'Auto') {
    $source = if (Get-Command $BwsPath -ErrorAction SilentlyContinue) { 'Bws' } else { 'Wsl' }
  }
  Write-Ok "token source: $source"
  if ($source -eq 'Bws') { return Get-TokenViaBws }
  return Get-TokenViaWsl
}

function Get-Text($Node) {
  if ($null -eq $Node) { return $null }
  return $Node.ToString()
}

function New-Text([string]$Value) { return [System.Text.Json.Nodes.JsonValue]::Create($Value) }

# Writes go through set_Item: PowerShell reads a string index set on a JsonObject as
# an int position and fails.

# Returns the child object at $Key, creating it when absent. The unary comma keeps
# PowerShell from enumerating the JsonObject into its key/value pairs.
function Get-OrAddObject([System.Text.Json.Nodes.JsonObject]$Parent, [string]$Key) {
  $child = $Parent[$Key]
  if ($null -eq $child) {
    $child = [System.Text.Json.Nodes.JsonObject]::new()
    $Parent.set_Item($Key, $child)
  }
  return , $child
}

# Sets a string property, recording it in $Changes only when the value differs.
# The path is what a person sees; the value is never shown.
function Set-Text([System.Text.Json.Nodes.JsonObject]$Parent, [string]$Key, [string]$Value, [string]$Path, [System.Collections.Generic.List[string]]$Changes) {
  if ((Get-Text $Parent[$Key]) -ne $Value) {
    $Parent.set_Item($Key, (New-Text $Value))
    $Changes.Add($Path)
  }
}

function Save-Config([bool]$Crlf, [bool]$TrailingNewline, $Root, [string]$OriginalText) {
  $options = [System.Text.Json.JsonSerializerOptions]::new()
  $options.WriteIndented = $true
  $options.Encoder = [System.Text.Encodings.Web.JavaScriptEncoder]::UnsafeRelaxedJsonEscaping
  $json = $Root.ToJsonString($options).Replace("`r`n", "`n")
  if ($TrailingNewline) { $json += "`n" }
  if ($Crlf) { $json = $json.Replace("`n", "`r`n") }

  # Claude Code rewrites this file while it runs; do not write over a change that
  # landed after we read it.
  if ([System.IO.File]::ReadAllText($ConfigPath) -ne $OriginalText) {
    Stop-Script "$ConfigPath changed while this ran - close Claude Code and re-run."
  }
  $temp = "$ConfigPath.$PID.tmp"
  try {
    [System.IO.File]::WriteAllText($temp, $json, [System.Text.UTF8Encoding]::new($false))
    [System.IO.File]::Move($temp, $ConfigPath, $true)
  } finally {
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Force }
  }
}

# --- main -------------------------------------------------------------------

if (-not (Test-Path -LiteralPath $ConfigPath)) { Stop-Script "$ConfigPath not found - nothing to change (is Claude Code set up on this machine?)." }
$originalText = [System.IO.File]::ReadAllText($ConfigPath)
try {
  $root = [System.Text.Json.Nodes.JsonNode]::Parse($originalText)
} catch {
  Stop-Script "$ConfigPath is not valid JSON ($($_.Exception.InnerException.Message)) - not touching it."
}
if ($root -isnot [System.Text.Json.Nodes.JsonObject]) { Stop-Script "$ConfigPath is not a JSON object - not touching it." }
$crlf = $originalText.Contains("`r`n")
$trailingNewline = $originalText.EndsWith("`n")

if ($DryRun) { Write-Host 'Dry run: nothing will be written.' }

if ($Remove) {
  Write-Step "Rolling back $ServerName in $ConfigPath"
  $servers = $root['mcpServers']
  $entry = $null
  if ($null -ne $servers) { $entry = $servers[$ServerName] }

  if (Test-Path -LiteralPath $BackupPath) {
    $backup = [System.Text.Json.Nodes.JsonNode]::Parse([System.IO.File]::ReadAllText($BackupPath))
    $existed = (Get-Text $backup['existed']) -eq 'true'
    if ($DryRun) {
      Write-Ok $(if ($existed) { "would restore the saved $ServerName entry from $BackupPath" } else { "would delete the $ServerName entry (it did not exist before)" })
      exit 0
    }
    $servers = Get-OrAddObject $root 'mcpServers'
    # Replacing in place keeps the entry where it sat among its siblings.
    if ($existed) { $servers.set_Item($ServerName, $backup['entry'].DeepClone()) } else { [void]$servers.Remove($ServerName) }
    Save-Config $crlf $trailingNewline $root $originalText
    Remove-Item -LiteralPath $BackupPath -Force
    Write-Ok $(if ($existed) { "restored the saved $ServerName entry" } else { "deleted the $ServerName entry" })
    Write-Host 'Restart Claude Code to pick it up.'
    exit 0
  }

  # No saved copy: only a stdio entry has a safe partial undo, the two env keys.
  if ($null -ne $entry -and $null -ne $entry['env']) {
    $keys = @('MEMORY_WORKER_URL', 'MEMORY_WORKER_TOKEN') | Where-Object { $entry['env'].AsObject().ContainsKey($_) }
    if ($keys) {
      if ($DryRun) { Write-Ok "would delete env.$($keys -join ', env.')"; exit 0 }
      foreach ($key in $keys) { [void]$entry['env'].AsObject().Remove($key) }
      Save-Config $crlf $trailingNewline $root $originalText
      Write-Ok "deleted env.$($keys -join ', env.')"
      Write-Host 'Restart Claude Code to pick it up.'
      exit 0
    }
  }
  Write-Ok "Nothing to restore: no saved copy at $BackupPath."
  exit 0
}

$WorkerBaseUrl = Resolve-WorkerBaseUrl
$WorkerMcpUrl = "$WorkerBaseUrl/mcp"

Write-Step "Fetching $SecretKey"
$token = Get-WorkerToken
Write-Ok "$SecretKey fetched ($($token.Length) chars, not shown)"

Write-Step "Updating $ServerName in $ConfigPath"
$servers = Get-OrAddObject $root 'mcpServers'
$entry = $servers[$ServerName]
$existed = $null -ne $entry
# Assigned inside the if, not from an if expression: an expression's output is
# enumerated, and a JsonObject enumerates into its key/value pairs.
$savedEntry = $null
if ($existed) { $savedEntry = $entry.DeepClone() }
$changes = [System.Collections.Generic.List[string]]::new()

if (-not $existed) {
  $entry = [System.Text.Json.Nodes.JsonObject]::new()
  $servers.set_Item($ServerName, $entry)
  $changes.Add("$ServerName entry (new)")
}
$type = Get-Text $entry['type']
$isStdio = $type -eq 'stdio' -or ($null -eq $type -and $null -ne $entry['command'])

if ($isStdio) {
  $environment = Get-OrAddObject $entry 'env'
  Set-Text $environment 'MEMORY_WORKER_URL' $WorkerBaseUrl 'env.MEMORY_WORKER_URL' $changes
  Set-Text $environment 'MEMORY_WORKER_TOKEN' $token 'env.MEMORY_WORKER_TOKEN' $changes
} elseif ($type -eq 'http' -or -not $existed) {
  Set-Text $entry 'type' 'http' 'type' $changes
  Set-Text $entry 'url' $WorkerMcpUrl 'url' $changes
  $headers = Get-OrAddObject $entry 'headers'
  Set-Text $headers 'Authorization' "Bearer $token" 'headers.Authorization' $changes
} else {
  Stop-Script "$ServerName has type '$type' - only http and stdio entries are handled. Not touching it."
}

if ($changes.Count -eq 0) {
  Write-Ok "$ServerName is already pointed at the Worker - nothing to change."
  exit 0
}

if ($DryRun) {
  foreach ($path in $changes) { Write-Ok "would set $path" }
  Write-Host ''
  Write-Host "Dry run: $($changes.Count) change(s), nothing written. Token redacted."
  exit 0
}

if (-not (Test-Path -LiteralPath $BackupPath)) {
  $backup = [System.Text.Json.Nodes.JsonObject]::new()
  $backup.set_Item('existed', [System.Text.Json.Nodes.JsonValue]::Create($existed))
  $backup.set_Item('entry', $savedEntry)
  [System.IO.File]::WriteAllText($BackupPath, $backup.ToJsonString(), [System.Text.UTF8Encoding]::new($false))
  Write-Ok "saved the previous entry to $BackupPath (holds the old credential; -Remove deletes it)"
} else {
  Write-Ok "kept the earlier saved entry at $BackupPath"
}
Save-Config $crlf $trailingNewline $root $originalText
foreach ($path in $changes) { Write-Ok "set $path" }
Write-Warn 'Claude Code rewrites .claude.json while it runs: if the change does not stick, close it and re-run.'
Write-Host ''
Write-Host 'Restart Claude Code to activate. Then smoke test: memory_recall and memory_search.'
