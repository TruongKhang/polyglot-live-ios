param(
  [Parameter(Position = 0)]
  [string]$Command = "check",
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$ExtraArgs
)

$ErrorActionPreference = "Stop"

$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
$FallbackElectron = "C:\Users\VSN-LT-009\Documents\projects\polyglot-live\node_modules\electron\dist\electron.exe"

$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($NodeCmd) {
  $NodeExe = $NodeCmd.Source
} elseif (Test-Path $FallbackElectron) {
  $NodeExe = $FallbackElectron
  $env:ELECTRON_RUN_AS_NODE = "1"
} else {
  Write-Error "Could not find node.exe on PATH or fallback Electron runtime at $FallbackElectron"
  exit 1
}

function Invoke-Node {
  param([string[]]$NodeArgs)
  Push-Location $RepoRoot
  try {
    & $NodeExe @NodeArgs 2>&1 | ForEach-Object {
      if ($_ -is [System.Management.Automation.ErrorRecord]) {
        [Console]::Error.WriteLine($_.ToString())
      } else {
        [Console]::Out.WriteLine($_)
      }
    }
    return $LASTEXITCODE
  } finally {
    Pop-Location
  }
}

function Resolve-TestFiles {
  param([string[]]$Patterns)
  $files = @()
  foreach ($pattern in $Patterns) {
    $fullPattern = Join-Path $RepoRoot $pattern
    $matched = Get-ChildItem -Path $fullPattern -File -ErrorAction SilentlyContinue | Sort-Object Name
    foreach ($item in $matched) {
      $files += $item.FullName
    }
  }
  return $files
}

switch ($Command) {
  "check" {
    $argsList = @("scripts/check.mjs")
    if ($ExtraArgs) { $argsList += $ExtraArgs }
    exit (Invoke-Node $argsList)
  }
  "test" {
    $testFiles = Resolve-TestFiles @("test/*.test.mjs")
    if ($testFiles.Count -eq 0) {
      Write-Error "No test files found matching test/*.test.mjs"
      exit 1
    }
    $argsList = @("--test") + $testFiles
    if ($ExtraArgs) { $argsList += $ExtraArgs }
    exit (Invoke-Node $argsList)
  }
  "test:unit" {
    $unitList = @(
      "test/core.test.mjs",
      "test/audio.test.mjs",
      "test/persistence-security.test.mjs",
      "test/ios-packaging.test.mjs"
    )
    $existing = Resolve-TestFiles $unitList
    if ($existing.Count -eq 0) {
      Write-Error "No unit test files found."
      exit 1
    }
    $argsList = @("--test") + $existing
    if ($ExtraArgs) { $argsList += $ExtraArgs }
    exit (Invoke-Node $argsList)
  }
  { $_ -eq "test-ui" -or $_ -eq "test:ui" } {
    $uiList = @(
      "test/ui-workflow.test.mjs",
      "test/ui-viewport.test.mjs"
    )
    $existing = Resolve-TestFiles $uiList
    if ($existing.Count -eq 0) {
      Write-Error "No UI test files found."
      exit 1
    }
    $argsList = @("--test") + $existing
    if ($ExtraArgs) { $argsList += $ExtraArgs }
    exit (Invoke-Node $argsList)
  }
  default {
    $argsList = @($Command)
    if ($ExtraArgs) { $argsList += $ExtraArgs }
    exit (Invoke-Node $argsList)
  }
}
