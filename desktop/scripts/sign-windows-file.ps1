[CmdletBinding()]
param([Parameter(Mandatory)][string] $Path)

$ErrorActionPreference = 'Stop'
$file = (Resolve-Path -LiteralPath $Path).Path
$content = [IO.File]::OpenRead($file)
try {
    # NSIS can present its generated uninstaller under a temporary file name.
    if ($content.ReadByte() -ne 0x4d -or $content.ReadByte() -ne 0x5a) {
        throw 'Expected a Windows Portable Executable.'
    }
} finally {
    $content.Dispose()
}
$tool = $env:DD_AUTHENTICODE_SIGNTOOL
if (!$tool -or !(Test-Path -LiteralPath $tool -PathType Leaf)) {
    throw 'Run the signing hook through build-windows.ps1 with Windows SDK SignTool.'
}
if (!$env:DD_AUTHENTICODE_TIMESTAMP_URL) { throw 'An RFC 3161 timestamp service is required.' }
$arguments = @('sign', '/fd', 'SHA256', '/tr', $env:DD_AUTHENTICODE_TIMESTAMP_URL, '/td', 'SHA256')
switch ($env:DD_AUTHENTICODE_PROVIDER) {
    'CertificateStore' {
        if ($env:DD_AUTHENTICODE_THUMBPRINT -notmatch '^[0-9A-Fa-f]{40}$') { throw 'Invalid certificate thumbprint.' }
        $arguments += @('/s', 'My', '/sha1', $env:DD_AUTHENTICODE_THUMBPRINT)
        if ($env:DD_AUTHENTICODE_CERTIFICATE_STORE -eq 'LocalMachine') { $arguments += '/sm' }
    }
    'ArtifactSigning' {
        $library = $env:DD_AUTHENTICODE_DLIB
        $metadata = $env:DD_AUTHENTICODE_METADATA
        if (!$library -or !$metadata) { throw 'Artifact Signing client library and metadata path are required.' }
        $arguments += @('/dlib', $library, '/dmdf', $metadata)
    }
    default { throw 'No approved signing provider was selected.' }
}
& $tool @arguments $file
if ($LASTEXITCODE -ne 0) { throw "SignTool sign failed with exit code $LASTEXITCODE." }
