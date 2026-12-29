# KASUR-01 and PATTOKI-01 (29 December 2026): append two reviewed ESPs to the
# quarantine marker of the immutable, already published signed 2.8.2. Their
# MB40-VL/ID terminals return the 49-byte records that only 2.8.2 and later
# read. The three published LHRCENTRAL ESPs stay first, in their order; the
# signed manifest, signature and image are never rewritten. Signing and
# publication keep firmware-2-8-2-hil-scope.ps1, which refuses these five.
# ADD applies the same rule (apps/add_backend/zk_add/zkt282_lhrcentral.py).
# See docs/zone-lite-2.8.2-release.md.

function Get-Zkt282KasurPattokiRelease {
    return @{
        GitSha = '6bd7ab71befd0ce7582b479b51a2ce26e64f75b7'
        ImageSha256 = 'cefd609f97bb5bd9fc3f58646dad3879a444e86dc8279d8927021624ee26651f'
        ApplicationSha256 = 'c5e0ea1011ee4afe4e7b59726a11f4f5f2468c63551bb3c18769223238566f41'
    }
}

# LHRCENTRAL-01, -02 and -03 as published, then KASUR-01 and PATTOKI-01. The
# powered-off backup ESP of the Pattoki terminal has the same terminal serial,
# so it can never be listed beside PATTOKI-01.
function Get-Zkt282KasurPattokiTargets {
    $targets = @(
        @{ connector_id = 'f95b7aba-b7e6-4d88-ba86-a13f629e61ca'; mac = 'ac:27:6e:a3:44:68'; terminal_serial = 'COVP232060159' }
        @{ connector_id = 'ab6a9ef6-537d-4658-9e3f-8b61ff9bba42'; mac = '14:c1:9f:46:97:d0'; terminal_serial = 'COVP232060174' }
        @{ connector_id = '932e1a4f-0151-45eb-bbd0-202df6dddc51'; mac = 'a4:cb:8f:d4:55:28'; terminal_serial = 'COVP232060177' }
        @{ connector_id = 'd3508961-85fb-45cd-b7d8-fcd8e53f9d47'; mac = '84:c7:bb:7a:11:3c'; terminal_serial = 'COVP232060181' }
        @{ connector_id = 'c179819a-f264-4dec-94f5-8cfb7dc07d46'; mac = 'cc:68:c7:83:c0:88'; terminal_serial = 'COVP232060183' }
    )
    return ,$targets
}

function Assert-Zkt282KasurPattokiTargets {
    param(
        [Parameter(Mandatory = $true)][string]$TargetsJson,
        [Parameter(Mandatory = $true)][int]$Expected
    )
    $pins = Get-Zkt282KasurPattokiTargets
    if (-not $TargetsJson.Trim().StartsWith('[')) { throw 'ZKT 2.8.2 KASUR-01 and PATTOKI-01 extension must be an ordered array' }
    # Windows PowerShell 5.1 emits a JSON array as one pipeline object; assign
    # it before wrapping it in @().
    $rows = ConvertFrom-Json -InputObject $TargetsJson
    $rows = @($rows)
    if ($rows.Count -ne $Expected) { throw "ZKT 2.8.2 KASUR-01 and PATTOKI-01 extension requires exactly $Expected ordered targets" }
    for ($index = 0; $index -lt $Expected; $index++) {
        $keys = @($rows[$index].PSObject.Properties | ForEach-Object { [string]$_.Name })
        if ($keys.Count -ne 3) { throw 'ZKT 2.8.2 KASUR-01 and PATTOKI-01 extension requires only exact identity fields' }
        foreach ($field in @('connector_id', 'mac', 'terminal_serial')) {
            if ($keys -cnotcontains $field -or $rows[$index].$field -isnot [string] -or
                $rows[$index].$field -cne $pins[$index][$field]) {
                throw 'ZKT 2.8.2 KASUR-01 and PATTOKI-01 extension differs from the reviewed exact ZKT identities or their order'
            }
        }
    }
}

function Assert-Zkt282KasurPattokiHilExtension {
    param(
        [string]$ExpectedGitSha,
        [string]$ExpectedImageSha256,
        [string]$ExpectedApplicationSha256,
        [string]$ExistingTargetsJson,
        [string]$ExtendedTargetsJson
    )
    $release = Get-Zkt282KasurPattokiRelease
    if ($ExpectedGitSha -cne $release.GitSha -or
        $ExpectedImageSha256 -cne $release.ImageSha256 -or
        $ExpectedApplicationSha256 -cne $release.ApplicationSha256) {
        throw 'KASUR-01 and PATTOKI-01 HIL extension requires the exact published 2.8.2 release identity'
    }
    Assert-Zkt282KasurPattokiTargets -TargetsJson $ExistingTargetsJson -Expected 3
    Assert-Zkt282KasurPattokiTargets -TargetsJson $ExtendedTargetsJson -Expected 5
}

# Preview proves, without changing anything, that the published 2.8.2 still
# holds its three LHRCENTRAL ESPs and that the running ADD admits the
# five-target marker; ADD fails every catalog read on a marker it cannot parse.
# Apply then replaces only the marker (with a backup) and re-checks the
# deployed catalog and package bytes.
function Invoke-Zkt282KasurPattokiHilExtension {
    param(
        [Parameter(Mandatory = $true)][string]$StoreDirectory,
        [Parameter(Mandatory = $true)][ValidateSet('preview', 'apply')][string]$Mode
    )
    $ErrorActionPreference = 'Stop'
    $pins = Get-Zkt282KasurPattokiRelease
    $extendedJson = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'hil-targets-2.8.2-kasur-pattoki.json'))
    $expected = ConvertFrom-Json -InputObject $extendedJson
    $expected = @($expected)
    if ($expected.Count -ne 5) { throw 'The reviewed 2.8.2 KASUR-01 and PATTOKI-01 scope must list exactly five ESPs.' }
    $arguments = @{
        StoreDirectory = $StoreDirectory
        Version = '2.8.2'
        ExpectedGitSha = $pins.GitSha
        ExpectedImageSha256 = $pins.ImageSha256
        ExpectedApplicationSha256 = $pins.ApplicationSha256
        ExistingTargetsJson = (ConvertTo-Json -InputObject @($expected[0..2]) -Depth 5 -Compress)
        ExtendedTargetsJson = $extendedJson
    }
    $check = Join-Path $PSScriptRoot 'check-deployed-firmware-contract.ps1'
    $extend = Join-Path $PSScriptRoot 'extend-ordered-hil-scope.ps1'
    $directory = Join-Path (Resolve-Path -LiteralPath $StoreDirectory).Path '2.8.2'
    $markerPath = Join-Path $directory '.hil-only.json'
    $package = @('manifest.json', 'manifest.sig', 'zone-lite-2.8.2.bin')
    $hash = { param($Path) (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }
    $before = @{}
    foreach ($name in $package) { $before[$name] = & $hash (Join-Path $directory $name) }
    $markerBefore = & $hash $markerPath
    $assertPackage = {
        foreach ($name in $package) {
            if ((& $hash (Join-Path $directory $name)) -cne $before[$name]) { throw 'The signed 2.8.2 package changed during the KASUR-01 and PATTOKI-01 extension.' }
        }
    }
    $published = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($markerPath))
    if (@($published.targets).Count -ne 3) {
        throw 'The 2.8.2 marker is not the published 3-target scope; inspect prior attempts before another run.'
    }
    # 1. The running ADD holds the published three-target scope as its current catalog.
    $state = @(& $check -SourceDirectory $directory -RequirePublishedHilRelease)
    if ($state.Count -ne 1 -or $state[0] -cne 'CATALOG_CURRENT') { throw 'The deployed ADD does not hold the published 2.8.2 HIL scope as current.' }
    # 2. Exact signed identity, image bytes, unrevoked marker and the three-target prefix.
    & $extend @arguments -PreviewOnly
    # 3. The running ADD must parse the five-target marker before it is written.
    $candidate = Join-Path ([IO.Path]::GetTempPath()) ('zkt-282-kasur-pattoki-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $candidate | Out-Null
    try {
        foreach ($name in @('manifest.json', 'manifest.sig')) {
            Copy-Item -LiteralPath (Join-Path $directory $name) -Destination (Join-Path $candidate $name)
        }
        $marker = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($markerPath))
        $marker.targets = @($expected)
        [IO.File]::WriteAllText((Join-Path $candidate '.hil-only.json'), (($marker | ConvertTo-Json -Depth 6 -Compress) + "`n"), (New-Object Text.UTF8Encoding($false)))
        $state = @(& $check -SourceDirectory $candidate -RequirePublishedHilRelease -AllowPreviousPrefixCount 3)
        if ($state.Count -ne 1 -or $state[0] -cne 'CATALOG_REFRESH_PENDING') {
            throw 'The deployed ADD does not admit the reviewed 5-target 2.8.2 scope; deploy its backend support first.'
        }
    } finally {
        Remove-Item -LiteralPath $candidate -Recurse -Force
    }
    & $assertPackage
    if ((& $hash $markerPath) -cne $markerBefore) { throw 'The 2.8.2 HIL marker changed during the preview.' }
    if ($Mode -eq 'preview') {
        Write-Host 'KASUR-01 and PATTOKI-01 preview passed: the deployed ADD admits the 5-target 2.8.2 scope; nothing was changed.'
        return
    }
    $backupsBefore = @(Get-ChildItem -LiteralPath $directory -Filter '.hil-scope-before-*.json' -File -Force | ForEach-Object { $_.Name })
    & $extend @arguments
    $backups = @(Get-ChildItem -LiteralPath $directory -Filter '.hil-scope-before-*.json' -File -Force | Where-Object { $backupsBefore -cnotcontains $_.Name })
    if ($backups.Count -ne 1 -or (& $hash $backups[0].FullName) -cne $markerBefore) { throw 'The exact prior 2.8.2 marker backup was not verified.' }
    # 4. The running ADD admits the replaced marker; its next catalog read refreshes it.
    $state = @(& $check -SourceDirectory $directory -RequirePublishedHilRelease -AllowPreviousPrefixCount 3)
    if ($state.Count -ne 1 -or @('CATALOG_CURRENT', 'CATALOG_REFRESH_PENDING') -cnotcontains $state[0]) {
        throw 'The deployed ADD did not verify the extended 2.8.2 HIL scope; inspect the marker and its backup.'
    }
    & $assertPackage
    $after = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($markerPath))
    if (@($after.targets).Count -ne $expected.Count) { throw 'The extended 2.8.2 marker has a different target count.' }
    for ($index = 0; $index -lt $expected.Count; $index++) {
        foreach ($field in @('connector_id', 'mac', 'terminal_serial')) {
            if (@($after.targets)[$index].$field -cne $expected[$index].$field) { throw 'The extended 2.8.2 marker has a different target identity or order.' }
        }
    }
    Write-Host "Extended the immutable 2.8.2 HIL quarantine to KASUR-01 and PATTOKI-01 ($($state[0])); previous marker preserved at $($backups[0].Name)."
}
