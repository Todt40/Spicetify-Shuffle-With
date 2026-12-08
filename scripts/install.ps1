# Copies the extension into Spicetify's Extensions folder, registers it and applies it.
# Usage: npm run install:win   or   pwsh scripts/install.ps1
$ErrorActionPreference = 'Stop'

if (-not (Get-Command spicetify -ErrorAction SilentlyContinue)) {
    throw 'spicetify not found. Install it first: https://spicetify.app/docs/getting-started'
}

$src    = Join-Path $PSScriptRoot '..\src\shuffle-with.js'
$config = Split-Path (spicetify -c)          # folder that contains config-xpui.ini
$dest   = Join-Path $config 'Extensions'

New-Item -ItemType Directory -Force $dest | Out-Null
Copy-Item $src $dest -Force
Write-Host "[shuffle-with] copied to $dest"

spicetify config extensions shuffle-with.js
spicetify apply
