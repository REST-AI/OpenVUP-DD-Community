# Run once with Windows PowerShell and once with pwsh. No Tauri build or signing.
$ErrorActionPreference = 'Stop'
$hostExe = (Get-Process -Id $PID).Path
$root = Join-Path ([IO.Path]::GetTempPath()) ("DD build test " + [guid]::NewGuid())
$project = Join-Path $root 'desktop project'
$scripts = Join-Path $project 'scripts'
$other = Join-Path $root 'other project'
$tool = Join-Path $root 'tauri stub.cmd'
$script = Join-Path $scripts 'build-windows.ps1'
$previous = $env:CARGO_TARGET_DIR
$null = New-Item -ItemType Directory -Path $root
try {
    $null = New-Item -ItemType Directory -Path $scripts, $other
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot '..\scripts\build-windows.ps1') -Destination $script
    @'
@echo off
set "dest=%CARGO_TARGET_DIR%\x86_64-pc-windows-msvc\release\bundle\nsis"
if not "%*"=="build --target x86_64-pc-windows-msvc --bundles nsis --no-sign" exit /b 2
mkdir "%dest%" || exit /b 3
cd > "%dest%\mock-setup.exe"
'@ | Set-Content -LiteralPath $tool -Encoding Ascii
    $env:CARGO_TARGET_DIR = $null
    $count = 0
    foreach ($location in $root, $scripts) {
        Push-Location -LiteralPath $location
        try {
            foreach ($file in $true, $false) {
                foreach ($explicit in $null, $project, $other) {
                    $count++
                    $output = Join-Path $root "case $count"
                    $arguments = @('-Community', '-TauriCliPath', $tool, '-OutputDirectory', $output)
                    if ($explicit) { $arguments += @('-ProjectDirectory', $explicit) }
                    if ($file) {
                        & $hostExe -NoProfile -NonInteractive -File $script @arguments | Out-Null
                    } else {
                        $params = @{ Community = $true; TauriCliPath = $tool; OutputDirectory = $output }
                        if ($explicit) { $params.ProjectDirectory = $explicit }
                        & $script @params | Out-Null
                    }
                    if ($LASTEXITCODE -ne 0) { throw "case $count failed ($LASTEXITCODE)" }
                    $report = Get-Content -LiteralPath (Join-Path $output 'windows-build.json') -Raw | ConvertFrom-Json
                    $expected = if ($explicit) { $explicit } else { $project }
                    if ((Get-Content -LiteralPath $report.Installer) -ne $expected -or
                        $report.Verification -ne 'CommunityWithoutAuthenticode' -or
                        (Get-FileHash -LiteralPath $report.Installer).Hash -ne $report.InstallerSHA256) {
                        throw "Wrong project or installer in case $count"
                    }
                }
            }
        } finally { Pop-Location }
    }
    try {
        & $script -Community -TauriCliPath $tool -OutputDirectory $root
        throw 'Existing output directory was accepted.'
    } catch { if ($_.Exception.Message -notlike 'OutputDirectory already exists.*') { throw } }
    try {
        & $script -Community -UnsignedCandidate -TauriCliPath $tool -OutputDirectory $root
        throw 'Conflicting signing modes were accepted.'
    } catch { if ($_.Exception.Message -notlike 'Choose a certificate*') { throw } }
    "PowerShell $($PSVersionTable.PSVersion): $count path checks and 2 guard checks passed"
} finally {
    $env:CARGO_TARGET_DIR = $previous
    Remove-Item -LiteralPath $root -Recurse -Force
}
