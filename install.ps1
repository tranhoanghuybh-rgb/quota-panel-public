$ErrorActionPreference = 'Stop'

$url = 'https://github.com/tranhoanghuybh-rgb/quota-panel-public/releases/download/v1.0.3/quota-panel.vsix'
$expected = '22ee3e6c78a66219adc5a0ae9d0f042fbac68afef3bebe422cacb6abd03b7ea3'
$tmp = Join-Path $env:TEMP 'quota-panel.vsix'

try {
    Invoke-WebRequest -Uri $url -OutFile $tmp -UseBasicParsing
    $actual = (Get-FileHash -Path $tmp -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -ne $expected) {
        Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        throw "SHA-256 không khớp (nhận được: $actual). Đã dừng cài đặt."
    }

    $cli = $null
    foreach ($name in @('antigravity', 'antigravity-ide', 'code')) {
        $command = Get-Command $name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($command) { $cli = $command.Source; break }
    }
    if (-not $cli -and $env:LOCALAPPDATA) {
        foreach ($relative in @(
            'Programs\Antigravity\bin\antigravity.cmd',
            'Programs\Antigravity\bin\antigravity-ide.cmd',
            'Programs\Microsoft VS Code\bin\code.cmd',
            'Programs\Microsoft VS Code\Code.exe'
        )) {
            $candidate = Join-Path $env:LOCALAPPDATA $relative
            if (Test-Path -LiteralPath $candidate -PathType Leaf) { $cli = $candidate; break }
        }
    }

    if ($cli) {
        & $cli --install-extension $tmp --force
        if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { throw "CLI cài đặt thất bại (mã $LASTEXITCODE)." }
    } else {
        $downloads = Join-Path $HOME 'Downloads'
        New-Item -ItemType Directory -Path $downloads -Force | Out-Null
        Copy-Item -LiteralPath $tmp -Destination (Join-Path $downloads 'quota-panel.vsix') -Force
        Write-Host 'Đã tải VSIX vào ~/Downloads/quota-panel.vsix. Mở Extensions (Ctrl+Shift+X) → ⋯ → Install from VSIX...'
    }
} finally {
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
}
