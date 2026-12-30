<#
.SYNOPSIS
Build an x64 Windows NSIS installer and verify embedded Authenticode signatures.
.DESCRIPTION
Use a publicly issued code-signing identity already available to Windows SignTool.
Artifact Signing requires an existing Public Trust profile and client DLL. Signing
credentials remain with the configured provider. Use UnsignedCandidate only for
local install testing. Verify published artifacts on a stock Windows trust store.
.EXAMPLE
.\desktop\scripts\build-windows.ps1 -TauriCliPath 'D:\tools\tauri.exe' -OutputDirectory 'D:\dd\candidate' -UnsignedCandidate
.EXAMPLE
.\desktop\scripts\build-windows.ps1 -TauriCliPath 'D:\tools\tauri.exe' -OutputDirectory 'D:\dd\release' -CertificateThumbprint $thumbprint
.EXAMPLE
.\desktop\scripts\build-windows.ps1 -TauriCliPath 'D:\tools\tauri.exe' -OutputDirectory 'D:\dd\release' -ArtifactSigningDlib $dlib -ArtifactSigningMetadata $publicTrustProfile
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $TauriCliPath,
    [Parameter(Mandatory)][string] $OutputDirectory,
    [ValidateNotNullOrEmpty()][string] $ProjectDirectory,
    [string] $ExecutableName = 'openvup-dd.exe',
    [string] $SignToolPath,
    [string] $SevenZipPath,
    [ValidatePattern('^[0-9a-fA-F]{40}$')][string] $CertificateThumbprint,
    [ValidateSet('CurrentUser', 'LocalMachine')][string] $CertificateStore = 'CurrentUser',
    [string] $ArtifactSigningDlib,
    [string] $ArtifactSigningMetadata,
    [uri] $TimestampUrl,
    [switch] $Community,
    [switch] $UnsignedCandidate
)

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Run the build on Windows with the x64 MSVC toolchain.' }
if ($ExecutableName -notmatch '^[^\\/:*?"<>|]+\.exe$') { throw 'ExecutableName must be an .exe file name.' }
$storeMode = [bool]$CertificateThumbprint
$artifactMode = [bool]($ArtifactSigningDlib -and $ArtifactSigningMetadata)
if ([bool]$ArtifactSigningDlib -ne [bool]$ArtifactSigningMetadata -or
    ([int]$storeMode + [int]$artifactMode + [int]$UnsignedCandidate.IsPresent + [int]$Community.IsPresent) -ne 1) {
    throw 'Choose a certificate thumbprint, an Artifact Signing DLL and metadata pair, Community or explicit UnsignedCandidate mode.'
}

# Windows PowerShell -File can bind defaults before $PSScriptRoot is set.
if (!$PSBoundParameters.ContainsKey('ProjectDirectory')) {
    $ProjectDirectory = Join-Path $PSScriptRoot '..'
}
$tool = (Resolve-Path -LiteralPath $TauriCliPath).Path
$project = (Resolve-Path -LiteralPath $ProjectDirectory).Path
$output = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
if (Test-Path -LiteralPath $output) { throw 'OutputDirectory already exists. Use a new directory for each installer build.' }
$cargoTarget = if ($env:CARGO_TARGET_DIR) {
    $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($env:CARGO_TARGET_DIR)
} else { Join-Path $output 'target' }
$nsis = Join-Path $cargoTarget 'x86_64-pc-windows-msvc\release\bundle\nsis'

$verifyTool = $null
$extractor = $null
$environment = @{}
if (!$UnsignedCandidate -and !$Community) {
    if (!$env:OPENVUP_DD_UPDATE_PUBKEY -or !($env:TAURI_SIGNING_PRIVATE_KEY_PATH -or $env:TAURI_SIGNING_PRIVATE_KEY)) {
        throw 'Public releases require the DD update public key and Tauri signing key.'
    }
    if (!$SignToolPath) { $SignToolPath = (Get-Command signtool.exe -ErrorAction Stop).Path }
    if (!$SevenZipPath) { $SevenZipPath = (Get-Command 7z.exe -ErrorAction Stop).Path }
    $verifyTool = (Resolve-Path -LiteralPath $SignToolPath).Path
    $extractor = (Resolve-Path -LiteralPath $SevenZipPath).Path
    if ($storeMode) {
        $certificate = Get-Item -LiteralPath "Cert:\$CertificateStore\My\$CertificateThumbprint"
        $now = Get-Date
        if (!$certificate.HasPrivateKey -or $certificate.Issuer -eq $certificate.Subject -or
            $certificate.EnhancedKeyUsageList.ObjectId -notcontains '1.3.6.1.5.5.7.3.3' -or
            $certificate.NotBefore -gt $now -or $certificate.NotAfter -lt $now) {
            throw 'Select an active CA-issued code-signing identity with access to its protected key.' }
        if (!$TimestampUrl) { $TimestampUrl = [uri]'http://timestamp.digicert.com' }
        $environment.DD_AUTHENTICODE_PROVIDER = 'CertificateStore'
        $environment.DD_AUTHENTICODE_THUMBPRINT = $CertificateThumbprint
        $environment.DD_AUTHENTICODE_CERTIFICATE_STORE = $CertificateStore
    } else {
        if (!$TimestampUrl) { $TimestampUrl = [uri]'http://timestamp.acs.microsoft.com' }
        $environment.DD_AUTHENTICODE_PROVIDER = 'ArtifactSigning'
        $environment.DD_AUTHENTICODE_DLIB = (Resolve-Path -LiteralPath $ArtifactSigningDlib).Path
        $environment.DD_AUTHENTICODE_METADATA = (Resolve-Path -LiteralPath $ArtifactSigningMetadata).Path
    }
    if (!$TimestampUrl.IsAbsoluteUri -or $TimestampUrl.Scheme -notin 'http', 'https') { throw 'Invalid timestamp URL.' }
    $environment.DD_AUTHENTICODE_SIGNTOOL = $verifyTool
    $environment.DD_AUTHENTICODE_TIMESTAMP_URL = $TimestampUrl.AbsoluteUri
}

$null = New-Item -ItemType Directory -Path $output
$arguments = @('build', '--target', 'x86_64-pc-windows-msvc', '--bundles', 'nsis')
if ($UnsignedCandidate -or $Community) {
    $arguments += '--no-sign'
} else {
    $windowsPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $override = @{
        bundle = @{ windows = @{ signCommand = @{
            cmd = $windowsPowerShell
            args = @('-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
                '-File', (Join-Path $PSScriptRoot 'sign-windows-file.ps1'), '-Path', '%1')
        } } }
    }
    $config = Join-Path $output 'tauri-signing.json'
    [IO.File]::WriteAllText($config, ($override | ConvertTo-Json -Depth 8), [Text.UTF8Encoding]::new($false))
    $arguments += @('--config', $config)
}

$environment.CARGO_TARGET_DIR = $cargoTarget
$previous = @{}
Push-Location -LiteralPath $project
try {
    foreach ($name in $environment.Keys) {
        $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
        [Environment]::SetEnvironmentVariable($name, $environment[$name], 'Process')
    }
    $buildStartedUtc = [DateTime]::UtcNow
    & $tool @arguments
    if ($LASTEXITCODE -ne 0) { throw "Tauri Windows build failed with exit code $LASTEXITCODE." }
} finally {
    foreach ($name in $previous.Keys) { [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process') }
    Pop-Location
}

$installers = @(Get-ChildItem -LiteralPath $nsis -Filter '*-setup.exe' -File | Where-Object {
    # NTFS and copy/rename tools can expose subsecond timestamp granularity differences.
    $_.LastWriteTimeUtc -ge $buildStartedUtc.AddSeconds(-1)
})
if ($installers.Count -ne 1) { throw 'The build did not produce exactly one fresh NSIS installer.' }
$installer = $installers[0].FullName
$signatures = @()
if ($Community) {
    $destination = Join-Path $output ('COMMUNITY-' + $installers[0].Name)
    $verification = 'CommunityWithoutAuthenticode'
} elseif ($UnsignedCandidate) {
    $destination = Join-Path $output ('UNSIGNED-VALIDATION-' + $installers[0].Name)
    $verification = 'UnsignedValidationCandidate'
} else {
    $extract = Join-Path $output 'installer-contents'
    & $extractor x $installer "-o$extract" -y | Out-Host
    if ($LASTEXITCODE -ne 0) { throw 'The completed installer could not be extracted for signature checking.' }
    $program = @(Get-ChildItem -LiteralPath $extract -Recurse -Filter $ExecutableName -File)
    if ($program.Count -ne 1) { throw 'Expected exactly one copy of the main executable inside NSIS.' }
    $signatures = @(& "$PSScriptRoot\verify-windows-signatures.ps1" -SignToolPath $verifyTool `
        -InstallerPath $installer -ExecutablePath $program[0].FullName -ExpectedThumbprint $CertificateThumbprint)
    $destination = Join-Path $output $installers[0].Name
    $verification = 'WindowsAuthenticodeVerified'
}
Copy-Item -LiteralPath $installer -Destination $destination
if (!$UnsignedCandidate -and !$Community) {
    & node (Join-Path $PSScriptRoot 'sign-update-artifact.mjs') $destination $tool
    if ($LASTEXITCODE -ne 0) { throw 'Could not sign the Windows update package.' }
}
$hash = (Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash.ToLowerInvariant()
[IO.File]::WriteAllText("$destination.sha256", "$hash  $(Split-Path $destination -Leaf)`n", [Text.UTF8Encoding]::new($false))
[pscustomobject]@{ Installer = $destination; InstallerSHA256 = $hash; Verification = $verification; Signatures = $signatures } |
    ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $output 'windows-build.json') -Encoding UTF8
Write-Output $destination
