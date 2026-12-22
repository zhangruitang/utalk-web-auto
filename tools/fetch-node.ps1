param(
  [string]$Version = "22.20.0",
  [Parameter(Mandatory = $true)][string]$Dest
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$name = "node-v$Version-win-x64"
$zip = Join-Path $env:TEMP "utalk-$name.zip"
$sums = Join-Path $env:TEMP "utalk-$name.sums.txt"

try {
  Invoke-WebRequest -Uri "https://nodejs.org/dist/v$Version/$name.zip" -OutFile $zip -UseBasicParsing
  Invoke-WebRequest -Uri "https://nodejs.org/dist/v$Version/SHASUMS256.txt" -OutFile $sums -UseBasicParsing

  $entry = Select-String -Path $sums -Pattern ([regex]::Escape("$name.zip")) | Select-Object -First 1
  if (-not $entry) { throw "checksum entry for $name.zip not found" }

  $expected = ($entry.Line -split "\s+")[0].ToLower()
  $actual = (Get-FileHash -Path $zip -Algorithm SHA256).Hash.ToLower()
  if ($expected -ne $actual) { throw "checksum mismatch" }

  if (Test-Path $Dest) { Remove-Item $Dest -Recurse -Force }
  New-Item -ItemType Directory -Path $Dest -Force | Out-Null
  Expand-Archive -Path $zip -DestinationPath $Dest -Force

  $inner = Join-Path $Dest $name
  if (Test-Path $inner) {
    Get-ChildItem -Path $inner -Force | Move-Item -Destination $Dest -Force
    Remove-Item $inner -Recurse -Force
  }

  if (-not (Test-Path (Join-Path $Dest "node.exe"))) { throw "node.exe missing after extraction" }
  exit 0
} catch {
  Write-Host "[ERROR] $($_.Exception.Message)"
  exit 1
} finally {
  Remove-Item $zip, $sums -Force -ErrorAction SilentlyContinue
}
