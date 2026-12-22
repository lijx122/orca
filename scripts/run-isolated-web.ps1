#Requires -Version 7.0
param(
  [string]$Sandbox = 'D:\tmp\orca-fork-sandbox',
  [int]$Port = 16768,
  [string]$Bind = '127.0.0.1',
  [string]$WebClientRoot = (Join-Path $PSScriptRoot '..\out\web'),
  [string]$OrcadEntry = '',
  [string]$HandoffMode = '',
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

$sandboxFull = [System.IO.Path]::GetFullPath($Sandbox)
$realUserProfile = [System.IO.Path]::GetFullPath($env:USERPROFILE)
$realAppDataOrca = if ($env:APPDATA) { [System.IO.Path]::GetFullPath((Join-Path $env:APPDATA 'orca')) } else { '' }
$realDotOrca = [System.IO.Path]::GetFullPath((Join-Path $realUserProfile '.orca'))

function Assert-InsideSandbox {
  param(
    [Parameter(Mandatory = $true)][string]$Name,
    [Parameter(Mandatory = $true)][string]$Value
  )
  $full = [System.IO.Path]::GetFullPath($Value)
  $prefix = $sandboxFull.TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar
  if (-not $full.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Isolation violation: $Name='$full' is outside sandbox '$sandboxFull'."
  }
  foreach ($forbidden in @($realUserProfile, $realAppDataOrca, $realDotOrca)) {
    if ($forbidden -and $full.Equals($forbidden, [System.StringComparison]::OrdinalIgnoreCase)) {
      throw "Isolation violation: $Name='$full' matches real host directory '$forbidden'."
    }
    if ($forbidden -and $full.StartsWith($forbidden.TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) {
      throw "Isolation violation: $Name='$full' is inside real host directory '$forbidden'."
    }
  }
  return $full
}

$isolatedPaths = [ordered]@{
  ORCA_USER_DATA          = Join-Path $sandboxFull 'user-data'
  ORCA_DEV_USER_DATA_PATH = Join-Path $sandboxFull 'user-data'
  HOME                    = Join-Path $sandboxFull 'home'
  USERPROFILE             = Join-Path $sandboxFull 'home'
  XDG_DATA_HOME           = Join-Path $sandboxFull 'xdg-data'
  XDG_CONFIG_HOME         = Join-Path $sandboxFull 'xdg-config'
  CODEX_HOME              = Join-Path $sandboxFull 'agents\codex'
  CLAUDE_CONFIG_DIR       = Join-Path $sandboxFull 'agents\claude'
  DSH_HOME                = Join-Path $sandboxFull 'agents\dsh'
  PI_CODING_AGENT_DIR     = Join-Path $sandboxFull 'agents\pi'
  QWEN_HOME               = Join-Path $sandboxFull 'agents\qwen'
  GROK_HOME               = Join-Path $sandboxFull 'agents\grok'
  COPILOT_HOME            = Join-Path $sandboxFull 'agents\copilot'
  HERMES_HOME             = Join-Path $sandboxFull 'agents\hermes'
  KIRO_HOME               = Join-Path $sandboxFull 'agents\kiro'
  KIMI_CODE_HOME          = Join-Path $sandboxFull 'agents\kimi-code'
}

foreach ($entry in $isolatedPaths.GetEnumerator()) {
  $validated = Assert-InsideSandbox -Name $entry.Key -Value $entry.Value
  New-Item -ItemType Directory -Force -Path $validated | Out-Null
  Set-Item -Path "Env:$($entry.Key)" -Value $validated
}

Remove-Item Env:ORCA_CODEX_HOME -ErrorAction SilentlyContinue
$env:ORCA_USER_DATA_PATH = $isolatedPaths.ORCA_USER_DATA

$webRootFull = [System.IO.Path]::GetFullPath($WebClientRoot)
if ($HandoffMode) {
  $env:ORCA_HANDOFF_MODE = $HandoffMode
} elseif (-not $env:ORCA_HANDOFF_MODE) {
  $env:ORCA_HANDOFF_MODE = 'ir-native'
}

Write-Output "[isolated-web] Sandbox validated: $sandboxFull"
Write-Output "[isolated-web] ORCA_USER_DATA=$($env:ORCA_USER_DATA)"
Write-Output "[isolated-web] HOME=$($env:HOME)"
Write-Output "[isolated-web] ORCA_HANDOFF_MODE=$($env:ORCA_HANDOFF_MODE)"
Write-Output "[isolated-web] Port=$Port Bind=$Bind WebClientRoot=$webRootFull"

if ($DryRun) {
  Write-Output '[isolated-web] DryRun complete; no server process started.'
  exit 0
}

if (-not (Test-Path (Join-Path $webRootFull 'web-index.html'))) {
  throw "Web client build not found at '$webRootFull\web-index.html'. Run 'pnpm run build:web' first."
}

if (-not $OrcadEntry) {
  $candidates = @(
    (Join-Path $PSScriptRoot '..\out\orcad\orcad-server.js'),
    (Join-Path $PSScriptRoot '..\out\orcad-template\orcad-server.js')
  )
  $OrcadEntry = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
}

if (-not $OrcadEntry -or -not (Test-Path $OrcadEntry)) {
  throw "orcad server entry not found. Run 'pnpm run build:orcad' or pass -OrcadEntry <path>."
}

& node $OrcadEntry --port $Port --bind $Bind --web-client-root $webRootFull --json
exit $LASTEXITCODE
