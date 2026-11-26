<#
  Builds a host-distributable client update from a release build.

    powershell -ExecutionPolicy Bypass -File scripts\make-update.ps1 [-OutDir update]

  Result: <OutDir>\client-update.zip + <OutDir>\manifest.json.
  Put the folder next to PulseWire.exe / pulsewire-host.exe (as "update"), or pass
  --update-dir to pulsewire-host. Clients connected to that host update themselves.
#>
param(
  [string]$OutDir = "update",
  [string]$Exe = "target\release\PulseWire.exe"
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
if (-not (Test-Path $Exe)) { throw "Не найден $Exe — сначала: cargo tauri build" }
$version = (Select-String -Path Cargo.toml -Pattern '^version\s*=\s*"([^"]+)"').Matches[0].Groups[1].Value
New-Item -ItemType Directory -Force $OutDir | Out-Null
$zip = Join-Path $OutDir 'client-update.zip'
$stage = Join-Path ([IO.Path]::GetTempPath()) ("pw-update-" + [guid]::NewGuid())
New-Item -ItemType Directory -Force $stage | Out-Null
Copy-Item $Exe (Join-Path $stage 'PulseWire.exe')
Set-Content -Path (Join-Path $stage 'version.txt') -Value $version -Encoding ascii
if (Test-Path $zip) { Remove-Item $zip -Force }
Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $zip -CompressionLevel Optimal
Remove-Item $stage -Recurse -Force
$hash = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
$size = (Get-Item $zip).Length
$manifest = [ordered]@{ version = $version; path = '/update/client-update.zip'; sha256 = $hash; size = $size; createdAt = (Get-Date).ToUniversalTime().ToString('o') }
($manifest | ConvertTo-Json) | Set-Content -Path (Join-Path $OutDir 'manifest.json') -Encoding ascii
Write-Host "PulseWire $version update -> $OutDir ($size bytes, sha256 $hash)"
