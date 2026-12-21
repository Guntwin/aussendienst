# build-win-resources.ps1
# Befüllt resources/jre und resources/osm vor dem Windows-Build
# (npm run build:win). Läuft auf Windows (PowerShell 5+).
#
#   powershell -ExecutionPolicy Bypass -File scripts\build-win-resources.ps1
#
# Danach: npm run build:win  →  release\*-win64\  (portabler Ordner)
#
# Voraussetzungen:
#   - JRE: keine (wird heruntergeladen)
#   - osmium: conda/Miniforge (osmium-tool hat keinen offiziellen
#     Windows-Build; conda-forge liefert win-64-Pakete)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

Write-Host "==> JRE 21 (Temurin, win-x64) herunterladen …" -ForegroundColor Cyan
$jreZip = Join-Path $env:TEMP "jre21-win-x64.zip"
Invoke-WebRequest -Uri "https://api.adoptium.net/v3/binary/latest/21/ga/windows/x64/jre/hotspot/normal/eclipse" -OutFile $jreZip

$extract = Join-Path $env:TEMP "jre21-extract"
Remove-Item -Recurse -Force $extract -ErrorAction SilentlyContinue
Expand-Archive -Path $jreZip -DestinationPath $extract -Force
$jre = Get-ChildItem $extract -Directory | Select-Object -First 1

$jreDest = Join-Path $root "resources\jre"
Remove-Item -Recurse -Force $jreDest -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force $jreDest | Out-Null
Copy-Item -Path (Join-Path $jre.FullName "*") -Destination $jreDest -Recurse
if (-not (Test-Path (Join-Path $jreDest "bin\java.exe"))) { throw "JRE-Layout unvollständig: bin\java.exe fehlt" }
Write-Host "    JRE nach resources\jre (java.exe vorhanden)" -ForegroundColor Green

Write-Host "==> osmium-tool via conda-forge (win-64) …" -ForegroundColor Cyan
$conda = Get-Command conda -ErrorAction SilentlyContinue
if (-not $conda) {
  throw "conda nicht gefunden. Bitte Miniforge/Miniconda installieren (https://github.com/conda-forge/miniforge), dann neu starten."
}
# Umgebung anlegen/befüllen (conda install -n erzeugt die Env bei Bedarf).
& conda install -n osm -y -c conda-forge osmium-tool
if ($LASTEXITCODE -ne 0) { throw "conda install osmium-tool fehlgeschlagen" }
# osmium.exe ist nicht statisch gelinkt (boost, zlib, expat, lz4, bz2, VC-Runtime):
# alle DLLs aus Library\bin neben die Exe legen (Windows sucht zuerst dort).
$prefix = (& conda run -n osm conda info --prefix).Trim()
$bin = Join-Path $prefix "Library\bin"
if (-not (Test-Path (Join-Path $bin "osmium.exe"))) { throw "osmium.exe nicht gefunden in $bin" }
$osmDest = Join-Path $root "resources\osm"
New-Item -ItemType Directory -Force $osmDest | Out-Null
Copy-Item (Join-Path $bin "osmium.exe") $osmDest\
Copy-Item (Join-Path $bin "*.dll") $osmDest\
# Funktionstest: DLLs müssen laden.
& (Join-Path $osmDest "osmium.exe") version
Write-Host "    osmium.exe + DLLs nach resources\osm" -ForegroundColor Green

Write-Host ""
Write-Host "Fertig. Jetzt: npm run build:win" -ForegroundColor Yellow
