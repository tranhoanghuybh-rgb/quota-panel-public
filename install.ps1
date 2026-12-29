param(
    [string]$VsixPath = '',
    [string]$Version = 'v1.1.0',
    [string]$ExpectedSha256 = ''
)

$ErrorActionPreference = 'Stop'

$repoUrl = 'https://github.com/tranhoanghuybh-rgb/quota-panel-public'
$tmpDir = $null

try {
    if (-not [string]::IsNullOrWhiteSpace($VsixPath)) {
        if (-not (Test-Path -LiteralPath $VsixPath -PathType Leaf)) {
            throw "Local VSIX not found: $VsixPath"
        }
        $targetVsix = (Resolve-Path -LiteralPath $VsixPath).ProviderPath
    } else {
        if ([string]::IsNullOrWhiteSpace($ExpectedSha256)) {
            throw 'ExpectedSha256 is required for remote downloads. Pass -ExpectedSha256 <hex> or use -VsixPath <local-file>.'
        }
        if ($Version -notmatch '^[A-Za-z0-9._-]+$' -or $Version.Contains('..')) {
            throw "Invalid version tag: $Version"
        }
        $expected = $ExpectedSha256.Trim().ToLowerInvariant()
        if ($expected -notmatch '^[0-9a-f]{64}$') {
            throw 'Invalid ExpectedSha256 (expected 64 hex characters).'
        }

        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        $tmpDir = Join-Path ([IO.Path]::GetTempPath()) ('quota-panel-' + [Guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null
        $targetVsix = Join-Path $tmpDir 'quota-panel.vsix'
        $url = "$repoUrl/releases/download/$Version/quota-panel.vsix"

        Invoke-WebRequest -Uri $url -OutFile $targetVsix -UseBasicParsing
        $actual = (Get-FileHash -LiteralPath $targetVsix -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actual -ne $expected) {
            throw "SHA-256 mismatch (got: $actual). Installation aborted."
        }
    }

    $cli = $null
    foreach ($name in @('antigravity', 'antigravity-ide', 'code')) {
        $command = Get-Command $name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($command) {
            $cli = $command.Source
            break
        }
    }
    if (-not $cli) {
        $roots = @($env:LOCALAPPDATA, $env:ProgramFiles, ${env:ProgramFiles(x86)}) | Where-Object { $_ }
        $relatives = @(
            'Programs\Antigravity IDE\bin\antigravity-ide.cmd',
            'Programs\Antigravity IDE\bin\antigravity.cmd',
            'Programs\Antigravity\bin\antigravity-ide.cmd',
            'Programs\Antigravity\bin\antigravity.cmd',
            'Antigravity IDE\bin\antigravity-ide.cmd',
            'Antigravity IDE\bin\antigravity.cmd',
            'Antigravity\bin\antigravity-ide.cmd',
            'Antigravity\bin\antigravity.cmd',
            'Programs\Microsoft VS Code\bin\code.cmd',
            'Microsoft VS Code\bin\code.cmd'
        )
        foreach ($root in $roots) {
            foreach ($relative in $relatives) {
                $candidate = Join-Path $root $relative
                if (Test-Path -LiteralPath $candidate -PathType Leaf) {
                    $cli = $candidate
                    break
                }
            }
            if ($cli) {
                break
            }
        }
    }

    if ($cli) {
        & $cli --install-extension $targetVsix --force
        if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) {
            throw "IDE CLI installation failed (exit code $LASTEXITCODE)."
        }
        Write-Host 'Quota Panel installed. Reload your IDE window and open Quota Panel from the sidebar or status bar.'
    } else {
        $userHome = $HOME
        if ([string]::IsNullOrWhiteSpace($userHome)) {
            $userHome = $env:USERPROFILE
        }
        $downloads = Join-Path $userHome 'Downloads'
        New-Item -ItemType Directory -Path $downloads -Force | Out-Null
        $dest = Join-Path $downloads 'quota-panel.vsix'
        if ([string]::Compare($targetVsix, $dest, $true) -ne 0) {
            Copy-Item -LiteralPath $targetVsix -Destination $dest -Force
        }
        Write-Host "Saved VSIX to $dest. Open Extensions (Ctrl+Shift+X) -> ... -> Install from VSIX..."
    }
} finally {
    if ($tmpDir -and (Test-Path -LiteralPath $tmpDir)) {
        Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
