param(
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$EvalArgs
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$scriptPath = Join-Path $repoRoot 'eval\run-eval.mjs'

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($nodeCmd) {
  & $nodeCmd.Source $scriptPath @EvalArgs
  exit $LASTEXITCODE
}

$electronExe = 'C:\Users\VSN-LT-009\Documents\projects\polyglot-live\node_modules\electron\dist\electron.exe'
if (-not (Test-Path $electronExe)) {
  Write-Error "Neither node nor Desktop electron.exe was found."
  exit 1
}

$env:ELECTRON_RUN_AS_NODE = '1'
$argStr = ($EvalArgs | ForEach-Object {
  if ($_ -match '\s') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ }
}) -join ' '
$output = cmd /c "`"$electronExe`" `"$scriptPath`" $argStr 2>&1"
$exitCode = $LASTEXITCODE
foreach ($line in $output) { Write-Output $line }
exit $exitCode
