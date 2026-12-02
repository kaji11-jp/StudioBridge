# StudioBridge Windows One-Line Installer
# Usage: irm https://raw.githubusercontent.com/kaji11-jp/StudioBridge/main/install.ps1 | iex
$ErrorActionPreference = "Stop"

$installDir = Join-Path $env:LOCALAPPDATA "Programs\StudioBridge"
$targetExe = Join-Path $installDir "studiobridge.exe"
$downloadUrl = "https://github.com/kaji11-jp/StudioBridge/releases/latest/download/studiobridge.exe"

Write-Host "========================================================" -ForegroundColor Cyan
Write-Host "  StudioBridge v2.0 CLI & MCP Installer" -ForegroundColor Cyan
Write-Host "========================================================" -ForegroundColor Cyan

if (-not (Test-Path $installDir)) {
    New-Item -ItemType Directory -Path $installDir -Force | Out-Null
}

# Support local offline copy when run beside studiobridge.exe, otherwise download latest release
$localExe = if ($PSScriptRoot) { Join-Path $PSScriptRoot "studiobridge.exe" } else { "" }
if ($localExe -and (Test-Path $localExe)) {
    Write-Host "[1/2] Installing local studiobridge.exe..." -ForegroundColor Cyan
    Copy-Item $localExe $targetExe -Force
} else {
    Write-Host "[1/2] Downloading studiobridge.exe from GitHub Releases..." -ForegroundColor Cyan
    try {
        Invoke-WebRequest -Uri $downloadUrl -OutFile $targetExe -UseBasicParsing
    } catch {
        Write-Host "`nERROR: Failed to download studiobridge.exe from:" -ForegroundColor Red
        Write-Host "  $downloadUrl" -ForegroundColor Yellow
        Write-Host "If no GitHub Release has been published yet, push a tag (e.g. v2.0.0) or build locally with 'npm run build:exe'." -ForegroundColor Yellow
        throw
    }
}
Write-Host "  OK -> $targetExe" -ForegroundColor Green

Write-Host "[2/2] Registering user PATH..." -ForegroundColor Cyan
$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if (-not $userPath) { $userPath = "" }
$parts = $userPath -split ';' | Where-Object { $_ -and ($_.TrimEnd('\') -ne $installDir.TrimEnd('\')) }
$newPath = ($parts + $installDir) -join ';'
[Environment]::SetEnvironmentVariable("Path", $newPath, "User")

# Also update current session PATH immediately
if (($env:Path -split ';') -notcontains $installDir) {
    $env:Path = "$env:Path;$installDir"
}
Write-Host "  OK -> PATH updated" -ForegroundColor Green

Write-Host "`nInstallation complete!" -ForegroundColor Green
Write-Host "  CLI Sync : studiobridge start" -ForegroundColor White
Write-Host "  Doctor   : studiobridge doctor" -ForegroundColor White
Write-Host "  MCP Mode : studiobridge mcp --autostart" -ForegroundColor White
Write-Host "  Plugin   : https://create.roblox.com/store/asset/104187612371514`n" -ForegroundColor Cyan
