# Runs Rust lib tests on Windows hosts.
#
# Why this script exists: the test harness executable links the Tauri
# runtime, whose comctl32 v6 imports (e.g. TaskDialogIndirect) only resolve
# when the binary carries a Common-Controls v6 manifest. Plain `cargo test`
# produces manifest-less test executables that abort at load time with
# STATUS_ENTRYPOINT_NOT_FOUND (exit 0xc0000139). This script embeds the
# manifest into the freshly linked test binary, then executes it.
#
# Usage (from repo root):  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/run-windows-lib-tests.ps1 [test filter...]
# Example:                 pwsh -File scripts/run-windows-lib-tests.ps1 -Release -Target x86_64-pc-windows-msvc desk_update::tests::

param(
    [switch]$Release,
    [string]$Target,
    [Parameter(Position = 0, ValueFromRemainingArguments = $true)]
    [string[]]$TestFilters
)

$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath (Join-Path $PSScriptRoot '..\src-tauri')

$manifestContent = @'
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <dependency>
    <dependentAssembly>
      <assemblyIdentity type="win32" name="Microsoft.Windows.Common-Controls" version="6.0.0.0" processorArchitecture="*" publicKeyToken="6595b64144ccf1df" language="*"/>
    </dependentAssembly>
  </dependency>
</assembly>
'@

# Use Cargo's exact output. The test executable can live outside deps/, and a
# previous build of the same crate may still be present in the target directory.
$cargoArgs = @('test', '--locked', '-p', 'codex-desk', '--lib', '--no-run', '--message-format=json-render-diagnostics')
if ($Release) { $cargoArgs += '--release' }
if ($Target) { $cargoArgs += @('--target', $Target) }
$executables = @(cargo @cargoArgs | ForEach-Object {
    $message = $_ | ConvertFrom-Json
    if ($message.reason -eq 'compiler-artifact' -and $message.profile.test -and
        $message.target.name -eq 'antigravity_cockpit_tools_lib' -and $message.executable) {
        $message.executable
    }
})
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
if ($executables.Count -ne 1) { throw "Expected one codex-desk lib test executable, got $($executables.Count)" }
$testExe = Get-Item -LiteralPath $executables[0]

$mt = Get-ChildItem 'C:\Program Files (x86)\Windows Kits\10\bin\*\x64\mt.exe' |
    Sort-Object FullName -Descending | Select-Object -First 1
if ($mt) {
    $manifestPath = [IO.Path]::GetTempFileName()
    try {
        Set-Content -LiteralPath $manifestPath -Value $manifestContent -Encoding UTF8
        & $mt.FullName -nologo -manifest $manifestPath "-outputresource:$($testExe.FullName);#1"
        if ($LASTEXITCODE -ne 0) { throw 'mt.exe manifest embedding failed' }
    } finally {
        Remove-Item -LiteralPath $manifestPath
    }
    Write-Host "Embedded Common-Controls v6 manifest into $($testExe.Name)"
} else {
    Write-Warning 'mt.exe (Windows SDK) not found; trying external manifest next to the test binary'
    Set-Content -LiteralPath "$($testExe.FullName).manifest" -Value $manifestContent -Encoding UTF8
}

# Invoke the harness directly with any positional test filters (cargo would
# re-link and discard the embedded manifest; the binary is already built).
& $testExe.FullName @TestFilters --color never --test-threads=1
exit $LASTEXITCODE
