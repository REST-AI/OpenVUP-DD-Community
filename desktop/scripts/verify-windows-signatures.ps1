<#
.SYNOPSIS
Verify the installed program and its NSIS installer using Windows Authenticode.
.EXAMPLE
.\desktop\scripts\verify-windows-signatures.ps1 -SignToolPath (Get-Command signtool.exe).Path -InstallerPath '.\OpenVUP DD_0.1.0_x64-setup.exe' -ExecutablePath "$env:LOCALAPPDATA\OpenVUP DD\openvup-dd.exe"
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $SignToolPath,
    [Parameter(Mandatory)][string] $InstallerPath,
    [Parameter(Mandatory)][string] $ExecutablePath,
    [string] $ExpectedThumbprint
)

$ErrorActionPreference = 'Stop'
$tool = (Resolve-Path -LiteralPath $SignToolPath).Path
$signatures = foreach ($artifact in $InstallerPath, $ExecutablePath) {
    $file = (Resolve-Path -LiteralPath $artifact).Path
    # Use embedded signatures and normal Windows Authenticode policy, and fail on missing timestamps.
    & $tool verify /pa /all /tw $file | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "Windows rejected the signature or timestamp for $(Split-Path $file -Leaf)." }
    $signature = Get-AuthenticodeSignature -LiteralPath $file
    if ($signature.Status -ne 'Valid' -or $signature.SignatureType -ne 'Authenticode' -or !$signature.TimeStamperCertificate) {
        throw "Expected a valid, timestamped Authenticode signature for $(Split-Path $file -Leaf)."
    }
    if ($ExpectedThumbprint -and $signature.SignerCertificate.Thumbprint -ne $ExpectedThumbprint) {
        throw 'Authenticode signer does not match the selected certificate.'
    }
    [pscustomobject]@{
        FileName = Split-Path $file -Leaf
        SHA256 = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
        Signer = $signature.SignerCertificate.Subject
        Issuer = $signature.SignerCertificate.Issuer
        CertificateThumbprint = $signature.SignerCertificate.Thumbprint
        Timestamped = $true
    }
}
# Managed signers may issue different short-lived certificates for the two files.
if ($signatures[0].Signer -ne $signatures[1].Signer -or $signatures[0].Issuer -ne $signatures[1].Issuer) {
    throw 'The installer and its executable were signed by different publisher identities.'
}
$signatures
