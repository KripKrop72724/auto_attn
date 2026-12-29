$ErrorActionPreference = 'Stop'
# Exercises the KASUR-01 and PATTOKI-01 preview/apply sequence and the real
# ordered extension writer against synthetic stores. Synthetic bytes cannot
# carry the real signed 2.8.2 digests, so a copy of the scope file pins these
# instead; test_hil_publication.ps1 checks the real pins. The deployed ADD is a
# stub that behaves like its catalog: the three LHRCENTRAL targets stay current
# until a catalog read refreshes.
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$root = Join-Path ([IO.Path]::GetTempPath()) ('kasur-pattoki-extension-' + [guid]::NewGuid().ToString('N'))
$deploy = Join-Path $root 'deploy/add'
$realGit = '6bd7ab71befd0ce7582b479b51a2ce26e64f75b7'
$realImage = 'cefd609f97bb5bd9fc3f58646dad3879a444e86dc8279d8927021624ee26651f'
$realApplication = 'c5e0ea1011ee4afe4e7b59726a11f4f5f2468c63551bb3c18769223238566f41'
$global:kasurChecks = New-Object System.Collections.ArrayList
$global:kasurCase = ''
function New-KasurStore([string]$Case, [string]$Mode) {
    $store = Join-Path $root ('store-' + $Case + '-' + $Mode)
    $release = Join-Path $store '2.8.2'
    New-Item -ItemType Directory -Path $release -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $release 'zone-lite-2.8.2.bin'), 'Synthetic 2.8.2 test image; not firmware.')
    [IO.File]::WriteAllText((Join-Path $release 'manifest.sig'), 'synthetic-test-signature')
    $releaseId = if ($Case -eq 'wrong-release-id') { 'zone-lite-2.8.2-other' } else { 'zone-lite-2.8.2' }
    $family = if ($Case -eq 'wrong-family') { 'hikvision' } else { 'zkt' }
    $manifest = [ordered]@{application_sha256=$script:application;firmware_family=$family;git_sha=$script:git;image_name='zone-lite-2.8.2.bin';image_sha256=$script:image;image_size=(Get-Item (Join-Path $release 'zone-lite-2.8.2.bin')).Length;release_id=$releaseId;version='2.8.2'}
    [IO.File]::WriteAllText((Join-Path $release 'manifest.json'), ($manifest | ConvertTo-Json -Compress))
    $targets = ConvertFrom-Json -InputObject $script:reviewedJson
    $targets = @($targets)
    if ($Case -eq 'partial-scope') { $targets = @($targets[0..1]) }
    elseif ($Case -eq 'four-targets') { $targets = @($targets[0..3]) }
    else { $targets = @($targets[0..2]) }
    if ($Case -eq 'other-connector') { $targets[2].connector_id = '0c1e0003-0000-4000-8000-000000000003' }
    $marker = [ordered]@{schema_version=2;version='2.8.2';git_sha=$script:git;image_sha256=$script:image;application_sha256=$script:application;targets=$targets}
    if ($Case -eq 'revoked-marker') { $marker.revoked_at = '2026-12-29T00:00:00Z' }
    [IO.File]::WriteAllText((Join-Path $release '.hil-only.json'), (($marker | ConvertTo-Json -Depth 6 -Compress) + "`n"))
    if ($Case -eq 'revoked') { [IO.File]::WriteAllText((Join-Path $release '.revoked.json'), '{}') }
    if ($Case -eq 'wrong-image') { [IO.File]::AppendAllText((Join-Path $release 'zone-lite-2.8.2.bin'), ' changed') }
    return $store
}
# The checked-in target list, except in the three cases that damage it.
function Set-KasurTargetList([string]$Case) {
    $json = $script:reviewedJson
    $rows = ConvertFrom-Json -InputObject $json
    $rows = @($rows)
    if ($Case -eq 'list-changed') { $json = $json.Replace('COVP232060183', 'COVP232060999') }
    if ($Case -eq 'list-order') { $json = ConvertTo-Json -InputObject @($rows[0, 1, 2, 4, 3]) -Depth 5 -Compress }
    if ($Case -eq 'list-kasur-only') { $json = ConvertTo-Json -InputObject @($rows[0..3]) -Depth 5 -Compress }
    [IO.File]::WriteAllText((Join-Path $deploy 'hil-targets-2.8.2-kasur-pattoki.json'), $json)
}
function Get-Hashes([string]$Release) {
    $hashes = @{}
    foreach ($name in @('manifest.json', 'manifest.sig', 'zone-lite-2.8.2.bin', '.hil-only.json')) {
        $hashes[$name] = (Get-FileHash -LiteralPath (Join-Path $Release $name)).Hash
    }
    return $hashes
}
try {
    New-Item -ItemType Directory -Path $deploy -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $repo 'deploy/add/extend-ordered-hil-scope.ps1') -Destination (Join-Path $deploy 'extend-ordered-hil-scope.ps1')
    $script:reviewedJson = [IO.File]::ReadAllText((Join-Path $repo 'deploy/add/hil-targets-2.8.2-kasur-pattoki.json'))
    $imageProbe = Join-Path $root 'probe.bin'
    [IO.File]::WriteAllText($imageProbe, 'Synthetic 2.8.2 test image; not firmware.')
    $script:git = 'b' * 40
    $script:application = 'c' * 64
    $script:image = (Get-FileHash -LiteralPath $imageProbe).Hash.ToLowerInvariant()
    $scope = [IO.File]::ReadAllText((Join-Path $repo 'deploy/add/firmware-2-8-2-kasur-pattoki-hil-scope.ps1'))
    foreach ($pin in @($realGit, $realImage, $realApplication)) {
        if (([regex]::Matches($scope, $pin)).Count -ne 1) { throw 'The KASUR-01 and PATTOKI-01 scope file no longer pins the 2.8.2 identity once' }
    }
    $scope = $scope.Replace($realGit, $script:git).Replace($realImage, $script:image).Replace($realApplication, $script:application)
    [IO.File]::WriteAllText((Join-Path $deploy 'firmware-2-8-2-kasur-pattoki-hil-scope.ps1'), $scope)
    [IO.File]::WriteAllText((Join-Path $deploy 'check-deployed-firmware-contract.ps1'), @'
param([string]$SourceDirectory, [switch]$RequirePublishedHilRelease, [ValidateRange(0,17)][int]$AllowPreviousPrefixCount = 0)
if (-not $RequirePublishedHilRelease) { throw 'The published-state check is required' }
foreach ($name in @('manifest.json', 'manifest.sig')) {
    if ((Get-FileHash -LiteralPath (Join-Path $SourceDirectory $name)).Hash -cne $global:kasurPackage[$name]) { throw 'The checked signed metadata differs' }
}
$marker = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText((Join-Path $SourceDirectory '.hil-only.json')))
$count = @($marker.targets).Count
[void]$global:kasurChecks.Add("$count/$AllowPreviousPrefixCount")
if ($global:kasurCase -eq 'deployed-refuses' -and $count -eq 5) { throw 'ADD_FIRMWARE_CONTRACT_REJECTED' }
if ($global:kasurCase -eq 'catalog-stale' -and -not $AllowPreviousPrefixCount) { Write-Output 'CATALOG_REFRESH_PENDING'; return }
if ($count -eq 3 -and -not $AllowPreviousPrefixCount) { Write-Output 'CATALOG_CURRENT'; return }
if ($count -eq 5 -and $AllowPreviousPrefixCount -eq 3) { Write-Output 'CATALOG_REFRESH_PENDING'; return }
throw 'Synthetic ADD refused this published state'
'@)
    . (Join-Path $deploy 'firmware-2-8-2-kasur-pattoki-hil-scope.ps1')
    $extended = ConvertFrom-Json -InputObject $script:reviewedJson
    $extended = @($extended)
    $cases = @('preview', 'apply', 'deployed-refuses', 'catalog-stale', 'revoked', 'revoked-marker', 'wrong-release-id', 'wrong-family',
               'wrong-image', 'partial-scope', 'four-targets', 'other-connector', 'list-changed', 'list-order', 'list-kasur-only')
    $refusals = @{
        'deployed-refuses' = 'ADD_FIRMWARE_CONTRACT_REJECTED'
        'catalog-stale' = 'does not hold the published 2.8.2 HIL scope as current'
        'revoked' = 'Revoked release marker present'
        'revoked-marker' = 'Revoked or unsupported HIL marker state'
        'wrong-release-id' = 'Published 2.8.2 release identity differs'
        'wrong-family' = 'Published 2.8.2 release identity differs'
        'wrong-image' = 'Published signed image differs'
        'partial-scope' = 'not the published 3-target scope'
        'four-targets' = 'not the published 3-target scope'
        'other-connector' = 'HIL target identity or order changed unexpectedly'
        'list-changed' = 'differs from the reviewed exact ZKT identities or their order'
        'list-order' = 'differs from the reviewed exact ZKT identities or their order'
        'list-kasur-only' = 'must list exactly five ESPs'
    }
    foreach ($case in $cases) {
        foreach ($mode in @('preview', 'apply')) {
            if ($case -in @('preview', 'apply') -and $case -ne $mode) { continue }
            $global:kasurCase = $case
            $global:kasurChecks.Clear()
            Set-KasurTargetList $case
            $store = New-KasurStore $case $mode
            $release = Join-Path $store '2.8.2'
            $before = Get-Hashes $release
            $global:kasurPackage = $before
            $failure = ''
            try { Invoke-Zkt282KasurPattokiHilExtension -StoreDirectory $store -Mode $mode } catch { $failure = $_.Exception.Message }
            $after = Get-Hashes $release
            foreach ($name in @('manifest.json', 'manifest.sig', 'zone-lite-2.8.2.bin')) {
                if ($after[$name] -cne $before[$name]) { throw "Signed package changed: $case/$mode" }
            }
            $backups = @(Get-ChildItem -LiteralPath $release -Filter '.hil-scope-before-*.json' -File -Force)
            $candidates = @(Get-ChildItem -LiteralPath ([IO.Path]::GetTempPath()) -Filter 'zkt-282-kasur-pattoki-*' -Directory -ErrorAction SilentlyContinue)
            if ($candidates.Count) { throw "Candidate marker directory was left behind: $case/$mode" }
            if ($case -eq 'apply') {
                if ($failure) { throw "KASUR-01 and PATTOKI-01 apply failed: $failure" }
                $marker = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText((Join-Path $release '.hil-only.json')))
                $targets = @($marker.targets)
                if ($targets.Count -ne 5 -or $marker.schema_version -ne 2 -or $marker.version -cne '2.8.2' -or $marker.git_sha -cne $script:git -or
                    $marker.image_sha256 -cne $script:image -or $marker.application_sha256 -cne $script:application) {
                    throw 'Applied KASUR-01 and PATTOKI-01 marker lost its identity or count'
                }
                for ($index = 0; $index -lt 5; $index++) {
                    foreach ($field in @('connector_id', 'mac', 'terminal_serial')) {
                        if ($targets[$index].$field -cne $extended[$index].$field) { throw 'Applied KASUR-01 and PATTOKI-01 marker changed a target identity or order' }
                    }
                }
                if ($backups.Count -ne 1 -or (Get-FileHash -LiteralPath $backups[0].FullName).Hash -cne $before['.hil-only.json']) { throw 'Exact prior marker backup missing' }
                if (($global:kasurChecks -join ',') -cne '3/0,5/3,5/3') { throw "Unexpected deployed checks: $($global:kasurChecks -join ',')" }
                # A second run is refused instead of treated as a retry.
                foreach ($again in @('preview', 'apply')) {
                    $failure = ''
                    try { Invoke-Zkt282KasurPattokiHilExtension -StoreDirectory $store -Mode $again } catch { $failure = $_.Exception.Message }
                    if ($failure -notmatch 'not the published 3-target scope') { throw "Re-run was not refused: $failure" }
                }
                if ((Get-Hashes $release)['.hil-only.json'] -cne $after['.hil-only.json']) { throw 'A refused re-run changed the marker' }
                continue
            }
            if ($after['.hil-only.json'] -cne $before['.hil-only.json'] -or $backups.Count) { throw "Marker changed: $case/$mode" }
            if ($case -eq 'preview') {
                if ($failure) { throw "KASUR-01 and PATTOKI-01 preview failed: $failure" }
                if (($global:kasurChecks -join ',') -cne '3/0,5/3') { throw "Unexpected deployed checks: $($global:kasurChecks -join ',')" }
                continue
            }
            if ($failure -notmatch [regex]::Escape($refusals[$case])) { throw "KASUR-01 and PATTOKI-01 extension did not refuse $case/$mode as expected: $failure" }
        }
    }
    Write-Host 'KASUR-01 and PATTOKI-01 HIL extension: preview, apply and refusal cases passed.'
} finally {
    Remove-Variable -Scope Global -Name kasurChecks, kasurCase, kasurPackage -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}
