# Publishes a new PulseWire version to GitHub Releases.
# Every running client sees it (check on start + every 20 min) and updates itself.
#
#   1. bump `version` in Cargo.toml ([workspace.package]) and src-tauri/tauri.conf.json
#   2. powershell -ExecutionPolicy Bypass -File scripts\release.ps1 -Notes "что нового"
#
# The release contains a single asset: PulseWire.exe (the update file).
param(
    [string]$Notes = "",
    [switch]$SkipBuild,
    [string]$Exe = "",
    [switch]$NoNotify
)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$cargo = Get-Content (Join-Path $root "Cargo.toml") -Raw
if ($cargo -notmatch '(?m)^version\s*=\s*"([^"]+)"') { throw "version not found in Cargo.toml" }
$version = $Matches[1]
$tag = "v$version"

$gh = (Get-Command gh -ErrorAction SilentlyContinue).Source
if (-not $gh) { $gh = "C:\Program Files\GitHub CLI\gh.exe" }

# "release not found" goes to stderr; in Windows PowerShell 5.1 that must not abort the script.
$prevPref = $ErrorActionPreference
$ErrorActionPreference = "Continue"
& $gh release view $tag 2>&1 | Out-Null
$exists = ($LASTEXITCODE -eq 0)
$ErrorActionPreference = $prevPref
if ($exists) { throw "Release $tag already exists - bump the version first." }

if (-not $SkipBuild) {
    Push-Location (Join-Path $root "src-tauri")
    cargo tauri build
    if ($LASTEXITCODE -ne 0) { Pop-Location; throw "build failed" }
    Pop-Location
}

$exe = if ($Exe) { $Exe } else { Join-Path $root "target\release\PulseWire.exe" }
if (-not (Test-Path $exe)) { throw "$exe not found" }
$sha = (Get-FileHash $exe -Algorithm SHA256).Hash.ToLower()

if (-not $Notes) { $Notes = "PulseWire $version" }
$body = "$Notes`n`nSHA-256 ``PulseWire.exe``: ``$sha``"

& $gh release create $tag $exe --title "PulseWire $version" --notes $body --latest
if ($LASTEXITCODE -ne 0) { throw "gh release create failed" }
Write-Host "Published $tag - clients will pick it up automatically."

# Telegram announcement. The bot token lives OUTSIDE the repo (the repo is public):
#   %APPDATA%\PulseWire\release-notify.json  ->  { "telegramBotToken": "...", "telegramChatId": "..." }
# Skip with -NoNotify.
if (-not $NoNotify) {
    $notifyFile = Join-Path $env:APPDATA "PulseWire\release-notify.json"
    if (Test-Path $notifyFile) {
        try {
            $cfg = Get-Content $notifyFile -Raw -Encoding UTF8 | ConvertFrom-Json
            $url = "https://github.com/luc1ferSemerninov/PulseWire/releases/tag/$tag"
            $esc = { param($t) $t.Replace('&', '&amp;').Replace('<', '&lt;').Replace('>', '&gt;') }
            # Notes usually start with "PulseWire X.Y.Z" - the bold title already says that.
            $notesBody = ($Notes -replace "^\s*PulseWire\s+$([regex]::Escape($version))\s*`r?`n?", "").Trim()
            $text = "<b>PulseWire $version</b>`n`n$(& $esc $notesBody)`n`n<a href=`"$url`">Скачать / подробнее</a>`nКлиенты обновятся сами при запуске или в течение 20 минут."
            $payload = @{ chat_id = "$($cfg.telegramChatId)"; text = $text; parse_mode = "HTML"; disable_web_page_preview = $true } | ConvertTo-Json -Compress
            $bytes = [System.Text.Encoding]::UTF8.GetBytes($payload)
            Invoke-RestMethod -Method Post -Uri "https://api.telegram.org/bot$($cfg.telegramBotToken)/sendMessage" -ContentType "application/json; charset=utf-8" -Body $bytes | Out-Null
            Write-Host "Telegram: announcement sent."
        } catch {
            Write-Warning "Telegram announcement failed: $($_.Exception.Message)"
        }
    } else {
        Write-Host "Telegram: $notifyFile not found, announcement skipped."
    }
}
