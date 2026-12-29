param([ValidateSet("2.6.16", "2.6.17", "2.6.18", "2.6.19", "2.6.20", "2.6.21", "2.6.23")][string]$BridgeVersion = "2.6.16")
$ErrorActionPreference = 'Stop'
$root = Join-Path ([IO.Path]::GetTempPath()) ('hil-publication-' + [guid]::NewGuid().ToString('N'))
$source = Join-Path $root 'package'
$store = Join-Path $root 'store'
$legacyStore = Join-Path $root 'legacy-store'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$publish = Join-Path $repo 'deploy/add/publish-firmware.ps1'
function Write-TestManifest {
    $path = Join-Path $source 'manifest.json'
    [IO.File]::WriteAllText($path, ($manifest | ConvertTo-Json -Depth 10 -Compress))
    & python (Join-Path $repo 'scripts/canonicalize_firmware_manifest.py') $path
    if ($LASTEXITCODE -ne 0) { throw 'Test manifest canonicalization failed' }
}
try {
New-Item -ItemType Directory -Path $source -Force | Out-Null
. (Join-Path $repo 'deploy/add/firmware-storage-contract.ps1')
$contractImage = Join-Path $root 'contract.bin'
$bridgeMarker = 'ZONE_STORAGE_CONTRACT_V3:BRIDGE:LEGACY=2:JOURNAL=1:READERS=3F:CAPTURE=1:AUTHORITY=1'
if ($BridgeVersion -ne '2.6.16') { $bridgeMarker += ':VERSION=' + $BridgeVersion }
[IO.File]::WriteAllText($contractImage, $bridgeMarker + [char]0)
$bridgeContract = Get-FirmwareStorageContract -ImagePath $contractImage -Version $BridgeVersion
if ($bridgeContract.compatibility_version -cne $BridgeVersion -or $bridgeContract.schema_version -ne 3 -or $bridgeContract.journal_capture -ne $true -or
    $bridgeContract.journal_read_format -ne 1 -or $bridgeContract.journal_reader_mask -ne 63 -or
    $bridgeContract.journal_write_format -ne 1 -or $bridgeContract.write_format -ne 1 -or
    $bridgeContract.delivery_authority -ne 'LEGACY_UNTIL_PERSISTED_ADD_CUTOVER' -or
    $bridgeContract.allowed_bootstrap_versions.Count -ne 3 -or
    $bridgeContract.allowed_bootstrap_images['2.6.15'] -ne '832c0c3d8dac6e41d7cd0a9d4fbe4508e4f66982fa5ddeceaca4dc5adcbd80d6') {
    throw 'Bridge reader or predecessor contract changed'
}
foreach ($other in @('2.6.15', '2.7.0', '9.9.9')) {
    $rejected = $false
    try { Get-FirmwareStorageContract -ImagePath $contractImage -Version $other | Out-Null } catch { $rejected = $true }
    if (-not $rejected) { throw 'Bridge marker signed as another version' }
}
foreach ($bad in @('', $bridgeMarker.Replace('CAPTURE=1', 'CAPTURE=0'),
    ($bridgeMarker + [char]0 + $bridgeMarker),
    ($bridgeMarker + [char]0 + 'ZONE_STORAGE_CONTRACT_V2:LEGACY'))) {
    [IO.File]::WriteAllText($contractImage, $bad + [char]0)
    $rejected = $false
    try { Get-FirmwareStorageContract -ImagePath $contractImage -Version $BridgeVersion | Out-Null } catch { $rejected = $true }
    if (-not $rejected) { throw 'Unqualified bridge storage marker accepted' }
}
$writerMarker = 'ZONE_STORAGE_CONTRACT_V4:WRITER:LEGACY=2:JOURNAL=1:READERS=3F:AUTHORITY=ADD:BRIDGE=2.6.17'
[IO.File]::WriteAllText($contractImage, $writerMarker + [char]0)
$writerContract = Get-FirmwareStorageContract -ImagePath $contractImage -Version '2.7.0'
if ($writerContract.schema_version -ne 4 -or $writerContract.delivery_authority -cne 'ADD' -or
    $writerContract.compatibility_version -cne '2.6.17' -or $writerContract.journal_reader_mask -ne 63 -or
    $writerContract.allowed_bootstrap_versions.Count -ne 1 -or
    $writerContract.allowed_bootstrap_images['2.6.17'] -cne 'f803361f8c3e1ed03f57814793942ebda45bbbd10cd0c1e77239602f5e6e32a1') {
    throw 'Writer accepted a different storage or rollback reader contract'
}
foreach ($bad in @($bridgeMarker, $writerMarker.Replace('ADD', 'LEGACY'),
    $writerMarker.Replace('2.6.17', '2.6.15'), ($writerMarker + [char]0 + $writerMarker),
    ($writerMarker + [char]0 + $bridgeMarker))) {
    [IO.File]::WriteAllText($contractImage, $bad + [char]0)
    $rejected = $false
    try { Get-FirmwareStorageContract -ImagePath $contractImage -Version '2.7.0' | Out-Null } catch { $rejected = $true }
    if (-not $rejected) { throw 'Unqualified writer marker accepted' }
}
foreach ($version in @('2.5.4', '2.6.0', '2.6.1', '2.6.2', '2.6.3', '2.6.4', '2.6.5', '2.6.6', '2.6.7', '2.6.8', '2.6.9', '2.6.10', '2.6.11', '2.6.12', '2.6.13', '2.6.14', '2.6.15')) {
    $mode = if ($version -eq '2.6.0') { 'SEGMENTED' } else { 'LEGACY' }
    $marker = if ($version -eq '2.6.15') {
        'ZONE_STORAGE_CONTRACT_V2:LEGACY:READ=2:LANES=3F:BASE=2.4.12,2.5.2,2.6.6,2.6.7,2.6.8,2.6.9,2.6.10,2.6.12,2.6.13,2.6.14'
    } elseif ($version -eq '2.6.14') {
        'ZONE_STORAGE_CONTRACT_V2:LEGACY:READ=2:LANES=3F:BASE=2.4.12,2.5.2,2.6.6,2.6.7,2.6.8,2.6.9,2.6.10,2.6.12,2.6.13'
    } elseif ($version -eq '2.6.13') {
        'ZONE_STORAGE_CONTRACT_V2:LEGACY:READ=2:LANES=3F:BASE=2.4.12,2.5.2,2.6.6,2.6.7,2.6.8,2.6.9,2.6.10,2.6.12'
    } elseif ($version -in @('2.6.11', '2.6.12')) {
        'ZONE_STORAGE_CONTRACT_V2:LEGACY:READ=2:LANES=3F:BASE=2.4.12,2.5.2,2.6.6,2.6.7,2.6.8,2.6.9,2.6.10'
    } elseif ($version -eq '2.6.10') {
        'ZONE_STORAGE_CONTRACT_V2:LEGACY:READ=2:LANES=3F:BASE=2.4.12,2.5.2,2.6.6,2.6.7,2.6.8,2.6.9'
    } elseif ($version -eq '2.6.9') {
        'ZONE_STORAGE_CONTRACT_V2:LEGACY:READ=2:LANES=3F:BASE=2.4.12,2.5.2,2.6.6,2.6.7,2.6.8'
    } elseif ($version -eq '2.6.8') {
        'ZONE_STORAGE_CONTRACT_V2:LEGACY:READ=2:LANES=3F:BASE=2.4.12,2.5.2,2.6.6,2.6.7'
    } elseif ($version -eq '2.6.7') {
        'ZONE_STORAGE_CONTRACT_V2:LEGACY:READ=2:LANES=3F:BASE=2.4.12,2.5.2,2.6.6'
    } elseif ($version -in @('2.6.1', '2.6.2', '2.6.3', '2.6.4', '2.6.5', '2.6.6')) {
        'ZONE_STORAGE_CONTRACT_V2:LEGACY:READ=2:LANES=3F:BASE=2.4.12,2.5.2'
    } else {
        "ZONE_STORAGE_CONTRACT_V1:${mode}:READ=2:LANES=3F:COMPAT=2.5.4"
    }
    [IO.File]::WriteAllText($contractImage, $marker + [char]0)
    $contract = Get-FirmwareStorageContract -ImagePath $contractImage -Version $version
    if ($contract.read_format -ne 2 -or $contract.reader_mask -ne 63) { throw 'Wrong reader contract' }
    if ($version -in @('2.6.1', '2.6.2', '2.6.3', '2.6.4', '2.6.5', '2.6.6', '2.6.7', '2.6.8', '2.6.9', '2.6.10', '2.6.11', '2.6.12', '2.6.13', '2.6.14', '2.6.15') -and
        ($contract.allowed_bootstrap_images['2.4.12'] -ne 'cf9e6e2deff0a237b0bb007fe95e2468fab2503fbceccc8d91c7834f0a6ba589' -or
         $contract.allowed_bootstrap_images['2.5.2'] -ne '4b4aa0697551f527b48b58e95229cd21e362f6ba25398a2d46263bdbf289146b')) {
        throw 'Direct predecessor image identities changed'
    }
    if ($version -in @('2.6.7', '2.6.8', '2.6.9', '2.6.10', '2.6.11', '2.6.12', '2.6.13', '2.6.14', '2.6.15') -and
        ($contract.allowed_bootstrap_versions.Count -ne $(if ($version -eq '2.6.15') { 10 } elseif ($version -eq '2.6.14') { 9 } elseif ($version -eq '2.6.13') { 8 } elseif ($version -in @('2.6.11', '2.6.12')) { 7 } elseif ($version -eq '2.6.10') { 6 } elseif ($version -eq '2.6.9') { 5 } elseif ($version -eq '2.6.8') { 4 } else { 3 }) -or
         $contract.allowed_bootstrap_images['2.6.6'] -ne '69ec4cf34204d84d76933c30510ed78d46ec11d294f7257697af19047ce6869e')) {
        throw 'Signed 2.6.6 HIL predecessor identity changed'
    }
    if ($version -in @('2.6.8', '2.6.9', '2.6.10', '2.6.11', '2.6.12', '2.6.13', '2.6.14', '2.6.15') -and
        $contract.allowed_bootstrap_images['2.6.7'] -ne '3bed51d23d85fe50c03642e95f1d1d1e0b45960ccbf97d551645c0b268da1f1c') {
        throw 'Signed 2.6.7 HIL predecessor identity changed'
    }
    if ($version -in @('2.6.9', '2.6.10', '2.6.11', '2.6.12', '2.6.13', '2.6.14', '2.6.15') -and
        $contract.allowed_bootstrap_images['2.6.8'] -ne 'fecc5df0223a3c7c8b019a445bcf829bc8d09dd93e920aecc8446908fadeadc6') {
        throw 'Signed 2.6.8 HIL predecessor identity changed'
    }
    if ($version -in @('2.6.10', '2.6.11', '2.6.12', '2.6.13', '2.6.14', '2.6.15') -and
        $contract.allowed_bootstrap_images['2.6.9'] -ne 'ad71339fef6926b21a21a05c1e1c4e30a936e0df5be6160871c7283841ad91b8') {
        throw 'Signed 2.6.9 HIL predecessor identity changed'
    }
    if ($version -in @('2.6.11', '2.6.12', '2.6.13', '2.6.14', '2.6.15') -and
        $contract.allowed_bootstrap_images['2.6.10'] -ne 'a95370b1487d9c1454dfb932c41432451f24ef69d0abc1292a5c0262c17c243c') {
        throw 'Signed 2.6.10 HIL predecessor identity changed'
    }
    if ($version -in @('2.6.13', '2.6.14', '2.6.15') -and
        $contract.allowed_bootstrap_images['2.6.12'] -ne '3f9028126c8dde9816486783a27a9802ed41179cd9f8caf9935deb79a0057fc1') {
        throw 'Signed 2.6.12 HIL predecessor identity changed'
    }
    if ($version -in @('2.6.14', '2.6.15') -and
        $contract.allowed_bootstrap_images['2.6.13'] -ne 'c7be4171153333563f9ed6e43f91376d42dfb9d3ca2faefda2ca6d1ac87b2def') {
        throw 'Signed 2.6.13 HIL predecessor identity changed'
    }
    if ($version -eq '2.6.15' -and
        $contract.allowed_bootstrap_images['2.6.14'] -ne '7d0381fc68a01b34ab6989dfed2b5a1a93f39c293bfd0b7db1734b0871fa6469') {
        throw 'Signed 2.6.14 HIL predecessor identity changed'
    }
    $other = if ($version -eq '2.6.0') { '2.5.4' } else { '2.6.0' }
    $rejected = $false
    try { Get-FirmwareStorageContract -ImagePath $contractImage -Version $other | Out-Null } catch { $rejected = $true }
    if (-not $rejected) { throw 'Wrong writer mode accepted' }
    [IO.File]::WriteAllText($contractImage, $marker + [char]0 + $marker)
    $rejected = $false
    try { Get-FirmwareStorageContract -ImagePath $contractImage -Version $version | Out-Null } catch { $rejected = $true }
    if (-not $rejected) { throw 'Ambiguous contract accepted' }
}
# The 2.7 platform images keep legacy authority; the fleet's exact 2.6.15
# joins their qualified rollback targets and no other contract can sign them.
$fleetMarker = 'ZONE_STORAGE_CONTRACT_V2:LEGACY:READ=2:LANES=3F:BASE=2.4.12,2.5.2,2.6.6,2.6.7,2.6.8,2.6.9,2.6.10,2.6.12,2.6.13,2.6.14,2.6.15'
foreach ($platformVersion in @('2.7.1', '2.7.2')) {
    [IO.File]::WriteAllText($contractImage, $fleetMarker + [char]0)
    $fleetContract = Get-FirmwareStorageContract -ImagePath $contractImage -Version $platformVersion
    if ($fleetContract.allowed_bootstrap_versions.Count -ne 11 -or $fleetContract.allowed_bootstrap_versions[10] -ne '2.6.15' -or
        $fleetContract.allowed_bootstrap_images['2.6.15'] -ne '832c0c3d8dac6e41d7cd0a9d4fbe4508e4f66982fa5ddeceaca4dc5adcbd80d6' -or
        $fleetContract.allowed_bootstrap_images['2.6.14'] -ne '7d0381fc68a01b34ab6989dfed2b5a1a93f39c293bfd0b7db1734b0871fa6469' -or
        $fleetContract.allowed_bootstrap_images['2.4.12'] -ne 'cf9e6e2deff0a237b0bb007fe95e2468fab2503fbceccc8d91c7834f0a6ba589') {
        throw "$platformVersion rollback targets changed"
    }
    foreach ($wrong in @('ZONE_STORAGE_CONTRACT_V2:LEGACY:READ=2:LANES=3F:BASE=2.4.12,2.5.2,2.6.6,2.6.7,2.6.8,2.6.9,2.6.10,2.6.12,2.6.13,2.6.14',
                         'ZONE_STORAGE_CONTRACT_V1:LEGACY:READ=2:LANES=3F:COMPAT=2.5.4', ($fleetMarker + [char]0 + $fleetMarker))) {
        [IO.File]::WriteAllText($contractImage, $wrong + [char]0)
        $rejected = $false
        try { Get-FirmwareStorageContract -ImagePath $contractImage -Version $platformVersion | Out-Null } catch { $rejected = $true }
        if (-not $rejected) { throw "$platformVersion accepted another storage contract" }
    }
}
# 2.7.3 also rolls back to 2.7.2, the image SLICTOWER-3FL runs; the two
# platform contracts never sign each other's versions.
$platformMarker = $fleetMarker + ',2.7.2'
[IO.File]::WriteAllText($contractImage, $platformMarker + [char]0)
$platformContract = Get-FirmwareStorageContract -ImagePath $contractImage -Version '2.7.3'
if ($platformContract.allowed_bootstrap_versions.Count -ne 12 -or $platformContract.allowed_bootstrap_versions[10] -ne '2.6.15' -or
    $platformContract.allowed_bootstrap_versions[11] -ne '2.7.2' -or
    $platformContract.allowed_bootstrap_images['2.7.2'] -ne 'e908496e0695d8c29e96a6f2db3840060eeab526c4012e29a3deef826f7c8eea' -or
    $platformContract.allowed_bootstrap_images['2.6.15'] -ne '832c0c3d8dac6e41d7cd0a9d4fbe4508e4f66982fa5ddeceaca4dc5adcbd80d6') {
    throw '2.7.3 rollback targets changed'
}
foreach ($platformVersion in @('2.7.1', '2.7.2')) {
    $rejected = $false
    try { Get-FirmwareStorageContract -ImagePath $contractImage -Version $platformVersion | Out-Null } catch { $rejected = $true }
    if (-not $rejected) { throw "$platformVersion accepted the 2.7.3 storage contract" }
}
# 2.7.4 also rolls back to 2.7.3, the panic-trace HIL image.
$traceMarker = $platformMarker + ',2.7.3'
[IO.File]::WriteAllText($contractImage, $traceMarker + [char]0)
$traceContract = Get-FirmwareStorageContract -ImagePath $contractImage -Version '2.7.4'
if ($traceContract.allowed_bootstrap_versions.Count -ne 13 -or $traceContract.allowed_bootstrap_versions[11] -ne '2.7.2' -or
    $traceContract.allowed_bootstrap_versions[12] -ne '2.7.3' -or
    $traceContract.allowed_bootstrap_images['2.7.3'] -ne '98855248bb4325103b5253ab4b15f4e939adf3ace89c208d463b09ec9ca21a6a' -or
    $traceContract.allowed_bootstrap_images['2.7.2'] -ne 'e908496e0695d8c29e96a6f2db3840060eeab526c4012e29a3deef826f7c8eea') {
    throw '2.7.4 rollback targets changed'
}
foreach ($platformVersion in @('2.7.1', '2.7.2', '2.7.3')) {
    $rejected = $false
    try { Get-FirmwareStorageContract -ImagePath $contractImage -Version $platformVersion | Out-Null } catch { $rejected = $true }
    if (-not $rejected) { throw "$platformVersion accepted the 2.7.4 storage contract" }
}
[IO.File]::WriteAllText($contractImage, $platformMarker + [char]0)
$rejected = $false
try { Get-FirmwareStorageContract -ImagePath $contractImage -Version '2.7.4' | Out-Null } catch { $rejected = $true }
if (-not $rejected) { throw '2.7.4 accepted the 2.7.3 storage contract' }
# 2.7.5 also rolls back to 2.7.4, the storage-inventory HIL image.
$inventoryMarker = $traceMarker + ',2.7.4'
[IO.File]::WriteAllText($contractImage, $inventoryMarker + [char]0)
$inventoryContract = Get-FirmwareStorageContract -ImagePath $contractImage -Version '2.7.5'
if ($inventoryContract.allowed_bootstrap_versions.Count -ne 14 -or $inventoryContract.allowed_bootstrap_versions[10] -ne '2.6.15' -or
    $inventoryContract.allowed_bootstrap_versions[11] -ne '2.7.2' -or $inventoryContract.allowed_bootstrap_versions[12] -ne '2.7.3' -or
    $inventoryContract.allowed_bootstrap_versions[13] -ne '2.7.4' -or
    $inventoryContract.allowed_bootstrap_images['2.7.4'] -ne '3e4bb613ab046df5ad29e4a1ab37fd801e1778e6b0d2c41c6604fe75bbea2fac' -or
    $inventoryContract.allowed_bootstrap_images['2.7.3'] -ne '98855248bb4325103b5253ab4b15f4e939adf3ace89c208d463b09ec9ca21a6a' -or
    $inventoryContract.allowed_bootstrap_images['2.7.2'] -ne 'e908496e0695d8c29e96a6f2db3840060eeab526c4012e29a3deef826f7c8eea' -or
    $inventoryContract.allowed_bootstrap_images['2.6.15'] -ne '832c0c3d8dac6e41d7cd0a9d4fbe4508e4f66982fa5ddeceaca4dc5adcbd80d6') {
    throw '2.7.5 rollback targets changed'
}
foreach ($platformVersion in @('2.7.1', '2.7.2', '2.7.3', '2.7.4')) {
    $rejected = $false
    try { Get-FirmwareStorageContract -ImagePath $contractImage -Version $platformVersion | Out-Null } catch { $rejected = $true }
    if (-not $rejected) { throw "$platformVersion accepted the 2.7.5 storage contract" }
}
foreach ($earlierMarker in @($traceMarker, $platformMarker, $fleetMarker)) {
    [IO.File]::WriteAllText($contractImage, $earlierMarker + [char]0)
    $rejected = $false
    try { Get-FirmwareStorageContract -ImagePath $contractImage -Version '2.7.5' | Out-Null } catch { $rejected = $true }
    if (-not $rejected) { throw '2.7.5 accepted an earlier platform storage contract' }
}
# 2.7.6 also rolls back to 2.7.5, the boot storage repair HIL image.
$repairMarker = $inventoryMarker + ',2.7.5'
[IO.File]::WriteAllText($contractImage, $repairMarker + [char]0)
$repairContract = Get-FirmwareStorageContract -ImagePath $contractImage -Version '2.7.6'
if ($repairContract.allowed_bootstrap_versions.Count -ne 15 -or $repairContract.allowed_bootstrap_versions[10] -ne '2.6.15' -or
    $repairContract.allowed_bootstrap_versions[11] -ne '2.7.2' -or $repairContract.allowed_bootstrap_versions[12] -ne '2.7.3' -or
    $repairContract.allowed_bootstrap_versions[13] -ne '2.7.4' -or $repairContract.allowed_bootstrap_versions[14] -ne '2.7.5' -or
    $repairContract.allowed_bootstrap_images['2.7.5'] -ne '430e2daf29dd99ff006a476ff584e4201493d661cee67e4b4f9ba15545b17a40' -or
    $repairContract.allowed_bootstrap_images['2.7.4'] -ne '3e4bb613ab046df5ad29e4a1ab37fd801e1778e6b0d2c41c6604fe75bbea2fac' -or
    $repairContract.allowed_bootstrap_images['2.7.3'] -ne '98855248bb4325103b5253ab4b15f4e939adf3ace89c208d463b09ec9ca21a6a' -or
    $repairContract.allowed_bootstrap_images['2.7.2'] -ne 'e908496e0695d8c29e96a6f2db3840060eeab526c4012e29a3deef826f7c8eea' -or
    $repairContract.allowed_bootstrap_images['2.6.15'] -ne '832c0c3d8dac6e41d7cd0a9d4fbe4508e4f66982fa5ddeceaca4dc5adcbd80d6') {
    throw '2.7.6 rollback targets changed'
}
foreach ($platformVersion in @('2.7.1', '2.7.2', '2.7.3', '2.7.4', '2.7.5')) {
    $rejected = $false
    try { Get-FirmwareStorageContract -ImagePath $contractImage -Version $platformVersion | Out-Null } catch { $rejected = $true }
    if (-not $rejected) { throw "$platformVersion accepted the 2.7.6 storage contract" }
}
foreach ($earlierMarker in @($inventoryMarker, $traceMarker, $platformMarker, $fleetMarker)) {
    [IO.File]::WriteAllText($contractImage, $earlierMarker + [char]0)
    $rejected = $false
    try { Get-FirmwareStorageContract -ImagePath $contractImage -Version '2.7.6' | Out-Null } catch { $rejected = $true }
    if (-not $rejected) { throw '2.7.6 accepted an earlier platform storage contract' }
}
# 2.7.7 also rolls back to 2.7.6, the last-resort reformat HIL image.
$reformatMarker = $repairMarker + ',2.7.6'
[IO.File]::WriteAllText($contractImage, $reformatMarker + [char]0)
$reformatContract = Get-FirmwareStorageContract -ImagePath $contractImage -Version '2.7.7'
if ($reformatContract.allowed_bootstrap_versions.Count -ne 16 -or $reformatContract.allowed_bootstrap_versions[10] -ne '2.6.15' -or
    $reformatContract.allowed_bootstrap_versions[11] -ne '2.7.2' -or $reformatContract.allowed_bootstrap_versions[12] -ne '2.7.3' -or
    $reformatContract.allowed_bootstrap_versions[13] -ne '2.7.4' -or $reformatContract.allowed_bootstrap_versions[14] -ne '2.7.5' -or
    $reformatContract.allowed_bootstrap_versions[15] -ne '2.7.6' -or
    $reformatContract.allowed_bootstrap_images['2.7.6'] -ne '9d7050768f1cb716e9bc11f9b7b4d20b423b3eccbe1531809130457998e96f0c' -or
    $reformatContract.allowed_bootstrap_images['2.7.5'] -ne '430e2daf29dd99ff006a476ff584e4201493d661cee67e4b4f9ba15545b17a40' -or
    $reformatContract.allowed_bootstrap_images['2.7.4'] -ne '3e4bb613ab046df5ad29e4a1ab37fd801e1778e6b0d2c41c6604fe75bbea2fac' -or
    $reformatContract.allowed_bootstrap_images['2.7.3'] -ne '98855248bb4325103b5253ab4b15f4e939adf3ace89c208d463b09ec9ca21a6a' -or
    $reformatContract.allowed_bootstrap_images['2.7.2'] -ne 'e908496e0695d8c29e96a6f2db3840060eeab526c4012e29a3deef826f7c8eea' -or
    $reformatContract.allowed_bootstrap_images['2.6.15'] -ne '832c0c3d8dac6e41d7cd0a9d4fbe4508e4f66982fa5ddeceaca4dc5adcbd80d6') {
    throw '2.7.7 rollback targets changed'
}
foreach ($platformVersion in @('2.7.1', '2.7.2', '2.7.3', '2.7.4', '2.7.5', '2.7.6')) {
    $rejected = $false
    try { Get-FirmwareStorageContract -ImagePath $contractImage -Version $platformVersion | Out-Null } catch { $rejected = $true }
    if (-not $rejected) { throw "$platformVersion accepted the 2.7.7 storage contract" }
}
foreach ($earlierMarker in @($repairMarker, $inventoryMarker, $traceMarker, $platformMarker, $fleetMarker)) {
    [IO.File]::WriteAllText($contractImage, $earlierMarker + [char]0)
    $rejected = $false
    try { Get-FirmwareStorageContract -ImagePath $contractImage -Version '2.7.7' | Out-Null } catch { $rejected = $true }
    if (-not $rejected) { throw '2.7.7 accepted an earlier platform storage contract' }
}
# 2.7.8 also rolls back to 2.7.7, the confirm-first exception HIL image; its
# marker is the 160 characters ADD's heartbeat field keeps.
$exceptionMarker = $reformatMarker + ',2.7.7'
if ($exceptionMarker.Length -ne 160) { throw '2.7.8 marker does not fit the heartbeat field exactly' }
[IO.File]::WriteAllText($contractImage, $exceptionMarker + [char]0)
$exceptionContract = Get-FirmwareStorageContract -ImagePath $contractImage -Version '2.7.8'
if ($exceptionContract.allowed_bootstrap_versions.Count -ne 17 -or $exceptionContract.allowed_bootstrap_versions[10] -ne '2.6.15' -or
    $exceptionContract.allowed_bootstrap_versions[11] -ne '2.7.2' -or $exceptionContract.allowed_bootstrap_versions[12] -ne '2.7.3' -or
    $exceptionContract.allowed_bootstrap_versions[13] -ne '2.7.4' -or $exceptionContract.allowed_bootstrap_versions[14] -ne '2.7.5' -or
    $exceptionContract.allowed_bootstrap_versions[15] -ne '2.7.6' -or $exceptionContract.allowed_bootstrap_versions[16] -ne '2.7.7' -or
    $exceptionContract.allowed_bootstrap_images['2.7.7'] -ne '6d9ee63dd7e5917c83a3ada14685405c0081073d593a7901487eb2a3fd2c3bc1' -or
    $exceptionContract.allowed_bootstrap_images['2.7.6'] -ne '9d7050768f1cb716e9bc11f9b7b4d20b423b3eccbe1531809130457998e96f0c' -or
    $exceptionContract.allowed_bootstrap_images['2.7.5'] -ne '430e2daf29dd99ff006a476ff584e4201493d661cee67e4b4f9ba15545b17a40' -or
    $exceptionContract.allowed_bootstrap_images['2.7.4'] -ne '3e4bb613ab046df5ad29e4a1ab37fd801e1778e6b0d2c41c6604fe75bbea2fac' -or
    $exceptionContract.allowed_bootstrap_images['2.7.3'] -ne '98855248bb4325103b5253ab4b15f4e939adf3ace89c208d463b09ec9ca21a6a' -or
    $exceptionContract.allowed_bootstrap_images['2.7.2'] -ne 'e908496e0695d8c29e96a6f2db3840060eeab526c4012e29a3deef826f7c8eea' -or
    $exceptionContract.allowed_bootstrap_images['2.6.15'] -ne '832c0c3d8dac6e41d7cd0a9d4fbe4508e4f66982fa5ddeceaca4dc5adcbd80d6') {
    throw '2.7.8 rollback targets changed'
}
foreach ($platformVersion in @('2.7.1', '2.7.2', '2.7.3', '2.7.4', '2.7.5', '2.7.6', '2.7.7')) {
    $rejected = $false
    try { Get-FirmwareStorageContract -ImagePath $contractImage -Version $platformVersion | Out-Null } catch { $rejected = $true }
    if (-not $rejected) { throw "$platformVersion accepted the 2.7.8 storage contract" }
}
foreach ($earlierMarker in @($reformatMarker, $repairMarker, $inventoryMarker, $traceMarker, $platformMarker, $fleetMarker)) {
    [IO.File]::WriteAllText($contractImage, $earlierMarker + [char]0)
    $rejected = $false
    try { Get-FirmwareStorageContract -ImagePath $contractImage -Version '2.7.8' | Out-Null } catch { $rejected = $true }
    if (-not $rejected) { throw '2.7.8 accepted an earlier platform storage contract' }
}
# 2.8.0 (2.7.8 with secure-pull terminals) also rolls back to 2.7.8, the
# production image, so the whole fleet upgrades in place; its marker is 166
# characters, within the 256 ADD's widened heartbeat field keeps.
$securePullMarker = $exceptionMarker + ',2.7.8'
if ($securePullMarker.Length -ne 166) { throw '2.8.0 marker length changed' }
[IO.File]::WriteAllText($contractImage, $securePullMarker + [char]0)
$securePullContract = Get-FirmwareStorageContract -ImagePath $contractImage -Version '2.8.0'
if ($securePullContract.allowed_bootstrap_versions.Count -ne 18 -or $securePullContract.allowed_bootstrap_images.Count -ne 18 -or
    ($securePullContract.allowed_bootstrap_versions[0..16] -join ',') -cne ($exceptionContract.allowed_bootstrap_versions -join ',') -or
    $securePullContract.allowed_bootstrap_versions[17] -ne '2.7.8' -or
    $securePullContract.allowed_bootstrap_images['2.7.8'] -ne 'b8d0ca7e20d28d4114cff56fc69676e681a37bf9f7e831a243a65f9a1a972a3e' -or
    @($exceptionContract.allowed_bootstrap_versions | Where-Object { $securePullContract.allowed_bootstrap_images[$_] -cne $exceptionContract.allowed_bootstrap_images[$_] }).Count -ne 0 -or
    $exceptionContract.allowed_bootstrap_images.Count -ne 17) {
    throw '2.8.0 rollback targets changed'
}
foreach ($platformVersion in @('2.7.1', '2.7.2', '2.7.3', '2.7.4', '2.7.5', '2.7.6', '2.7.7', '2.7.8')) {
    $rejected = $false
    try { Get-FirmwareStorageContract -ImagePath $contractImage -Version $platformVersion | Out-Null } catch { $rejected = $true }
    if (-not $rejected) { throw "$platformVersion accepted the 2.8.0 storage contract" }
}
foreach ($earlierMarker in @($exceptionMarker, $reformatMarker, $repairMarker, $inventoryMarker, $traceMarker, $platformMarker, $fleetMarker)) {
    [IO.File]::WriteAllText($contractImage, $earlierMarker + [char]0)
    $rejected = $false
    try { Get-FirmwareStorageContract -ImagePath $contractImage -Version '2.8.0' | Out-Null } catch { $rejected = $true }
    if (-not $rejected) { throw '2.8.0 accepted an earlier platform storage contract' }
}
# 2.8.1 (2.8.0 with the rollback-slot gate fix) also rolls back to 2.8.0, the
# secure-pull HIL image, so its devices upgrade in place, and keeps 2.7.8; its
# marker is 172 characters.
$slotGateMarker = $securePullMarker + ',2.8.0'
if ($slotGateMarker.Length -ne 172) { throw '2.8.1 marker length changed' }
[IO.File]::WriteAllText($contractImage, $slotGateMarker + [char]0)
$slotGateContract = Get-FirmwareStorageContract -ImagePath $contractImage -Version '2.8.1'
if ($slotGateContract.allowed_bootstrap_versions.Count -ne 19 -or $slotGateContract.allowed_bootstrap_images.Count -ne 19 -or
    ($slotGateContract.allowed_bootstrap_versions[0..17] -join ',') -cne ($securePullContract.allowed_bootstrap_versions -join ',') -or
    $slotGateContract.allowed_bootstrap_versions[18] -ne '2.8.0' -or
    $slotGateContract.allowed_bootstrap_images['2.8.0'] -ne '21ac81b292b463cf7fa1bf0d6ce364a49493951836ad962a19dcae049f40ed76' -or
    $slotGateContract.allowed_bootstrap_images['2.7.8'] -ne 'b8d0ca7e20d28d4114cff56fc69676e681a37bf9f7e831a243a65f9a1a972a3e' -or
    @($securePullContract.allowed_bootstrap_versions | Where-Object { $slotGateContract.allowed_bootstrap_images[$_] -cne $securePullContract.allowed_bootstrap_images[$_] }).Count -ne 0 -or
    $securePullContract.allowed_bootstrap_images.Count -ne 18) {
    throw '2.8.1 rollback targets changed'
}
foreach ($platformVersion in @('2.7.1', '2.7.2', '2.7.3', '2.7.4', '2.7.5', '2.7.6', '2.7.7', '2.7.8', '2.8.0')) {
    $rejected = $false
    try { Get-FirmwareStorageContract -ImagePath $contractImage -Version $platformVersion | Out-Null } catch { $rejected = $true }
    if (-not $rejected) { throw "$platformVersion accepted the 2.8.1 storage contract" }
}
foreach ($earlierMarker in @($securePullMarker, $exceptionMarker, $reformatMarker, $repairMarker, $inventoryMarker, $traceMarker, $platformMarker, $fleetMarker)) {
    [IO.File]::WriteAllText($contractImage, $earlierMarker + [char]0)
    $rejected = $false
    try { Get-FirmwareStorageContract -ImagePath $contractImage -Version '2.8.1' | Out-Null } catch { $rejected = $true }
    if (-not $rejected) { throw '2.8.1 accepted an earlier platform storage contract' }
}
# 2.8.2 (2.8.1 with 49-byte attendance records) also rolls back to 2.8.1, the
# rollback-slot gate image, so its devices upgrade in place, and keeps 2.7.8
# and 2.8.0; its marker is 178 characters.
$records49Marker = $slotGateMarker + ',2.8.1'
if ($records49Marker.Length -ne 178) { throw '2.8.2 marker length changed' }
[IO.File]::WriteAllText($contractImage, $records49Marker + [char]0)
$records49Contract = Get-FirmwareStorageContract -ImagePath $contractImage -Version '2.8.2'
if ($records49Contract.allowed_bootstrap_versions.Count -ne 20 -or $records49Contract.allowed_bootstrap_images.Count -ne 20 -or
    ($records49Contract.allowed_bootstrap_versions[0..18] -join ',') -cne ($slotGateContract.allowed_bootstrap_versions -join ',') -or
    $records49Contract.allowed_bootstrap_versions[19] -ne '2.8.1' -or
    $records49Contract.allowed_bootstrap_images['2.8.1'] -ne '21238fa36df844642545e8c2f6bcfec03be37470890b776a600c39c0cdd1f5f0' -or
    $records49Contract.allowed_bootstrap_images['2.8.0'] -ne '21ac81b292b463cf7fa1bf0d6ce364a49493951836ad962a19dcae049f40ed76' -or
    $records49Contract.allowed_bootstrap_images['2.7.8'] -ne 'b8d0ca7e20d28d4114cff56fc69676e681a37bf9f7e831a243a65f9a1a972a3e' -or
    @($slotGateContract.allowed_bootstrap_versions | Where-Object { $records49Contract.allowed_bootstrap_images[$_] -cne $slotGateContract.allowed_bootstrap_images[$_] }).Count -ne 0 -or
    $slotGateContract.allowed_bootstrap_images.Count -ne 19) {
    throw '2.8.2 rollback targets changed'
}
# 2.8.3 (2.8.2 holding 4096 terminal users) keeps exactly 2.8.2's rollback
# targets and 178-character marker; 2.8.2 is not one of them.
$userCapContract = Get-FirmwareStorageContract -ImagePath $contractImage -Version '2.8.3'
if ((ConvertTo-Json -InputObject $userCapContract -Depth 5 -Compress) -cne (ConvertTo-Json -InputObject $records49Contract -Depth 5 -Compress) -or
    $userCapContract.allowed_bootstrap_versions -contains '2.8.2') {
    throw '2.8.3 rollback targets differ from 2.8.2'
}
foreach ($platformVersion in @('2.7.1', '2.7.2', '2.7.3', '2.7.4', '2.7.5', '2.7.6', '2.7.7', '2.7.8', '2.8.0', '2.8.1')) {
    $rejected = $false
    try { Get-FirmwareStorageContract -ImagePath $contractImage -Version $platformVersion | Out-Null } catch { $rejected = $true }
    if (-not $rejected) { throw "$platformVersion accepted the 2.8.2 storage contract" }
}
foreach ($earlierMarker in @($slotGateMarker, $securePullMarker, $exceptionMarker, $reformatMarker, $repairMarker, $inventoryMarker, $traceMarker, $platformMarker, $fleetMarker)) {
    [IO.File]::WriteAllText($contractImage, $earlierMarker + [char]0)
    foreach ($records49Version in @('2.8.2', '2.8.3')) {
        $rejected = $false
        try { Get-FirmwareStorageContract -ImagePath $contractImage -Version $records49Version | Out-Null } catch { $rejected = $true }
        if (-not $rejected) { throw "$records49Version accepted an earlier platform storage contract" }
    }
}
[IO.File]::WriteAllText($contractImage, $fleetMarker + [char]0)
$rejected = $false
try { Get-FirmwareStorageContract -ImagePath $contractImage -Version '2.7.3' | Out-Null } catch { $rejected = $true }
if (-not $rejected) { throw '2.7.3 accepted the 2.7.1 storage contract' }
$rejected = $false
try { Get-FirmwareStorageContract -ImagePath $contractImage -Version '2.6.15' | Out-Null } catch { $rejected = $true }
if (-not $rejected) { throw 'The 2.7 platform contract signed 2.6.15' }
[IO.File]::WriteAllText($contractImage, 'old-application')
if ($null -ne (Get-FirmwareStorageContract -ImagePath $contractImage -Version '2.5.3')) { throw 'Old signing changed' }
$rejected = $false
try { Get-FirmwareStorageContract -ImagePath $contractImage -Version '2.6.0' | Out-Null } catch { $rejected = $true }
if (-not $rejected) { throw 'Missing contract accepted' }
$image = Join-Path $source 'zone-lite-2.6.0.bin'
[IO.File]::WriteAllText($image, 'fixture, not deployable firmware')
$manifest = @{version='2.6.0';image_name='zone-lite-2.6.0.bin';image_sha256=(Get-FileHash $image).Hash.ToLowerInvariant();image_size=(Get-Item $image).Length;git_sha=('a'*40);application_sha256=('c'*64)}
Write-TestManifest
[IO.File]::WriteAllText((Join-Path $source 'manifest.sig'), 'test-signature')
[IO.File]::WriteAllText((Join-Path $source 'SHA256SUMS'), 'test')
$targets='[{"connector_id":"first","mac":"a4:cb:8f:d4:66:01","terminal_serial":"SERIAL1"},{"connector_id":"second","mac":"a4:cb:8f:d4:66:02","terminal_serial":"SERIAL2"}]'
& $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.0 -PublicationMode HIL_ONLY -HilTargetsJson $targets
$marker=Get-Content (Join-Path $store "2.6.0/.hil-only.json") -Raw | ConvertFrom-Json
if($marker.schema_version -ne 2 -or $marker.targets.Count -ne 2 -or $marker.targets[0].connector_id -cne 'first' -or $marker.application_sha256 -cne ('c'*64)) { throw 'Incorrect ordered marker' }
& $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.0 -PublicationMode HIL_ONLY -HilTargetsJson $targets
$bad=@(
    '[{"connector_id":"first","mac":"a4:cb:8f:d4:66:01","terminal_serial":"SERIAL1"},{"connector_id":"first","mac":"a4:cb:8f:d4:66:02","terminal_serial":"SERIAL2"}]',
    '[{"connector_id":"first","mac":"*","terminal_serial":"SERIAL1"}]',
    '[{"connector_id":"second","mac":"a4:cb:8f:d4:66:02","terminal_serial":"SERIAL2"},{"connector_id":"first","mac":"a4:cb:8f:d4:66:01","terminal_serial":"SERIAL1"}]'
)
foreach($scope in $bad) {
    $rejected=$false
    try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.0 -PublicationMode HIL_ONLY -HilTargetsJson $scope } catch { $rejected=$true }
    if(-not $rejected) { throw 'Invalid or changed scope accepted' }
}
$extend = Join-Path $repo 'deploy/add/extend-ordered-hil-scope.ps1'
$extended = '[{"connector_id":"first","mac":"a4:cb:8f:d4:66:01","terminal_serial":"SERIAL1"},{"connector_id":"second","mac":"a4:cb:8f:d4:66:02","terminal_serial":"SERIAL2"},{"connector_id":"third","mac":"a4:cb:8f:d4:66:03","terminal_serial":"SERIAL3"}]'
$extensionArgs = @{
    StoreDirectory = $store
    Version = '2.6.0'
    ExpectedGitSha = ('a'*40)
    ExpectedImageSha256 = [string]$manifest.image_sha256
    ExpectedApplicationSha256 = ('c'*64)
    ExistingTargetsJson = $targets
    ExtendedTargetsJson = $extended
}
& $extend @extensionArgs -PreviewOnly
if ((Get-Content (Join-Path $store '2.6.0/.hil-only.json') -Raw | ConvertFrom-Json).targets.Count -ne 2) { throw 'Preview mutated HIL scope' }
$imageBefore = (Get-FileHash (Join-Path $store '2.6.0/zone-lite-2.6.0.bin')).Hash
$signatureBefore = (Get-FileHash (Join-Path $store '2.6.0/manifest.sig')).Hash
& $extend @extensionArgs
& $extend @extensionArgs
$expanded = Get-Content (Join-Path $store '2.6.0/.hil-only.json') -Raw | ConvertFrom-Json
if ($expanded.targets.Count -ne 3 -or $expanded.targets[2].connector_id -cne 'third') { throw 'HIL scope did not extend in order' }
if ((Get-FileHash (Join-Path $store '2.6.0/zone-lite-2.6.0.bin')).Hash -cne $imageBefore -or
    (Get-FileHash (Join-Path $store '2.6.0/manifest.sig')).Hash -cne $signatureBefore) { throw 'Signed release bytes changed' }
if (@(Get-ChildItem -LiteralPath (Join-Path $store '2.6.0') -Filter '.hil-scope-before-*.json' -Force).Count -ne 1) { throw 'Missing or duplicate HIL scope backup' }
$extensionArgs.ExtendedTargetsJson = '[{"connector_id":"second","mac":"a4:cb:8f:d4:66:02","terminal_serial":"SERIAL2"},{"connector_id":"first","mac":"a4:cb:8f:d4:66:01","terminal_serial":"SERIAL1"},{"connector_id":"third","mac":"a4:cb:8f:d4:66:03","terminal_serial":"SERIAL3"}]'
$rejected = $false
try { & $extend @extensionArgs } catch { $rejected = $true }
if (-not $rejected) { throw 'Reordered HIL scope extension accepted' }
& $publish -SourceDirectory $source -StoreDirectory $legacyStore -Version 2.6.0 -PublicationMode HIL_ONLY -HilTargetMac 'ac:27:6e:a3:07:f8'
$legacy=Get-Content (Join-Path $legacyStore "2.6.0/.hil-only.json") -Raw | ConvertFrom-Json
if($legacy.schema_version -ne 1 -or $legacy.target_mac -cne 'ac:27:6e:a3:07:f8') { throw 'Legacy HIL broken' }
# ZKT 2.6.1 may be published only to the five reviewed, ordered HIL targets.
. (Join-Path $repo 'deploy/add/firmware-2-6-1-hil-scope.ps1')
$exact261 = Get-Content -LiteralPath (Join-Path $repo 'deploy/add/hil-targets-2.6.1.json') -Raw
Assert-Zkt261HilScope -HilTargetsJson $exact261
foreach ($scope in @('', '[]', '{', $targets)) {
    $rejected = $false
    try { Assert-Zkt261HilScope -HilTargetsJson $scope } catch { $rejected = $true }
    if (-not $rejected) { throw 'Invalid 2.6.1 HIL scope accepted' }
}
$zkt261Image = Join-Path $source 'zone-lite-2.6.1.bin'
[IO.File]::WriteAllText($zkt261Image, 'ZKT 2.6.1 fixture, not deployable firmware')
$manifest = @{version='2.6.1';firmware_family='zkt';project_name='zone_lite';release_id='zone-lite-2.6.1';image_name='zone-lite-2.6.1.bin';image_sha256=(Get-FileHash $zkt261Image).Hash.ToLowerInvariant();image_size=(Get-Item $zkt261Image).Length;git_sha=('a'*40);application_sha256=('e'*64)}
Write-TestManifest
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.1 -PublicationMode AVAILABLE } catch { $rejected = $true }
if (-not $rejected) { throw 'Direct 2.6.1 production publication accepted' }
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.1 -PublicationMode HIL_ONLY -HilTargetsJson $targets } catch { $rejected = $true }
if (-not $rejected) { throw 'Partial 2.6.1 HIL scope accepted' }
& $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.1 -PublicationMode HIL_ONLY -HilTargetsJson $exact261
$zkt261Marker = Get-Content -LiteralPath (Join-Path $store '2.6.1/.hil-only.json') -Raw | ConvertFrom-Json
if ($zkt261Marker.targets.Count -ne 5 -or $zkt261Marker.application_sha256 -cne ('e'*64)) { throw '2.6.1 HIL marker is incomplete' }
# The corrected direct build keeps the same five exact terminals in order.
. (Join-Path $repo 'deploy/add/firmware-2-6-2-hil-scope.ps1')
$exact262 = Get-Content -LiteralPath (Join-Path $repo 'deploy/add/hil-targets-2.6.2.json') -Raw
Assert-Zkt262HilScope -HilTargetsJson $exact262
foreach ($scope in @('', '[]', '{', $targets)) {
    $rejected = $false
    try { Assert-Zkt262HilScope -HilTargetsJson $scope } catch { $rejected = $true }
    if (-not $rejected) { throw 'Invalid 2.6.2 HIL scope accepted' }
}
$zkt262Image = Join-Path $source 'zone-lite-2.6.2.bin'
[IO.File]::WriteAllText($zkt262Image, 'ZKT 2.6.2 fixture, not deployable firmware')
$manifest.version='2.6.2'
$manifest.release_id='zone-lite-2.6.2'
$manifest.image_name='zone-lite-2.6.2.bin'
$manifest.image_sha256=(Get-FileHash $zkt262Image).Hash.ToLowerInvariant()
$manifest.image_size=(Get-Item $zkt262Image).Length
Write-TestManifest
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.2 -PublicationMode AVAILABLE } catch { $rejected = $true }
if (-not $rejected) { throw 'Direct 2.6.2 production publication accepted' }
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.2 -PublicationMode HIL_ONLY -HilTargetsJson $targets } catch { $rejected = $true }
if (-not $rejected) { throw 'Partial 2.6.2 HIL scope accepted' }
& $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.2 -PublicationMode HIL_ONLY -HilTargetsJson $exact262
$zkt262Marker = Get-Content -LiteralPath (Join-Path $store '2.6.2/.hil-only.json') -Raw | ConvertFrom-Json
if ($zkt262Marker.targets.Count -ne 5 -or $zkt262Marker.application_sha256 -cne ('e'*64)) { throw '2.6.2 HIL marker is incomplete' }
# The cached-digest direct build keeps the same five exact terminals in order.
. (Join-Path $repo 'deploy/add/firmware-2-6-3-hil-scope.ps1')
$exact263 = Get-Content -LiteralPath (Join-Path $repo 'deploy/add/hil-targets-2.6.3.json') -Raw
Assert-Zkt263HilScope -HilTargetsJson $exact263
foreach ($scope in @('', '[]', '{', $targets)) {
    $rejected = $false
    try { Assert-Zkt263HilScope -HilTargetsJson $scope } catch { $rejected = $true }
    if (-not $rejected) { throw 'Invalid 2.6.3 HIL scope accepted' }
}
$zkt263Image = Join-Path $source 'zone-lite-2.6.3.bin'
[IO.File]::WriteAllText($zkt263Image, 'ZKT 2.6.3 fixture, not deployable firmware')
$manifest.version='2.6.3'
$manifest.release_id='zone-lite-2.6.3'
$manifest.image_name='zone-lite-2.6.3.bin'
$manifest.image_sha256=(Get-FileHash $zkt263Image).Hash.ToLowerInvariant()
$manifest.image_size=(Get-Item $zkt263Image).Length
Write-TestManifest
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.3 -PublicationMode AVAILABLE } catch { $rejected = $true }
if (-not $rejected) { throw 'Direct 2.6.3 production publication accepted' }
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.3 -PublicationMode HIL_ONLY -HilTargetsJson $targets } catch { $rejected = $true }
if (-not $rejected) { throw 'Partial 2.6.3 HIL scope accepted' }
& $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.3 -PublicationMode HIL_ONLY -HilTargetsJson $exact263
$zkt263Marker = Get-Content -LiteralPath (Join-Path $store '2.6.3/.hil-only.json') -Raw | ConvertFrom-Json
if ($zkt263Marker.targets.Count -ne 5 -or $zkt263Marker.application_sha256 -cne ('e'*64)) { throw '2.6.3 HIL marker is incomplete' }
# The reserved-worker direct build keeps the same five exact terminals in order.
. (Join-Path $repo 'deploy/add/firmware-2-6-4-hil-scope.ps1')
$exact264 = Get-Content -LiteralPath (Join-Path $repo 'deploy/add/hil-targets-2.6.4.json') -Raw
Assert-Zkt264HilScope -HilTargetsJson $exact264
foreach ($scope in @('', '[]', '{', $targets)) {
    $rejected = $false
    try { Assert-Zkt264HilScope -HilTargetsJson $scope } catch { $rejected = $true }
    if (-not $rejected) { throw 'Invalid 2.6.4 HIL scope accepted' }
}
$zkt264Image = Join-Path $source 'zone-lite-2.6.4.bin'
[IO.File]::WriteAllText($zkt264Image, 'ZKT 2.6.4 fixture, not deployable firmware')
$manifest.version='2.6.4'
$manifest.release_id='zone-lite-2.6.4'
$manifest.image_name='zone-lite-2.6.4.bin'
$manifest.image_sha256=(Get-FileHash $zkt264Image).Hash.ToLowerInvariant()
$manifest.image_size=(Get-Item $zkt264Image).Length
Write-TestManifest
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.4 -PublicationMode AVAILABLE } catch { $rejected = $true }
if (-not $rejected) { throw 'Direct 2.6.4 production publication accepted' }
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.4 -PublicationMode HIL_ONLY -HilTargetsJson $targets } catch { $rejected = $true }
if (-not $rejected) { throw 'Partial 2.6.4 HIL scope accepted' }
& $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.4 -PublicationMode HIL_ONLY -HilTargetsJson $exact264
$zkt264Marker = Get-Content -LiteralPath (Join-Path $store '2.6.4/.hil-only.json') -Raw | ConvertFrom-Json
if ($zkt264Marker.targets.Count -ne 5 -or $zkt264Marker.application_sha256 -cne ('e'*64)) { throw '2.6.4 HIL marker is incomplete' }
# The OTA confirmation direct build keeps the same five exact terminals in order.
. (Join-Path $repo 'deploy/add/firmware-2-6-5-hil-scope.ps1')
$exact265 = Get-Content -LiteralPath (Join-Path $repo 'deploy/add/hil-targets-2.6.5.json') -Raw
Assert-Zkt265HilScope -HilTargetsJson $exact265
foreach ($scope in @('', '[]', '{', $targets)) {
    $rejected = $false
    try { Assert-Zkt265HilScope -HilTargetsJson $scope } catch { $rejected = $true }
    if (-not $rejected) { throw 'Invalid 2.6.5 HIL scope accepted' }
}
$zkt265Image = Join-Path $source 'zone-lite-2.6.5.bin'
[IO.File]::WriteAllText($zkt265Image, 'ZKT 2.6.5 fixture, not deployable firmware')
$manifest.version='2.6.5'
$manifest.release_id='zone-lite-2.6.5'
$manifest.image_name='zone-lite-2.6.5.bin'
$manifest.image_sha256=(Get-FileHash $zkt265Image).Hash.ToLowerInvariant()
$manifest.image_size=(Get-Item $zkt265Image).Length
Write-TestManifest
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.5 -PublicationMode AVAILABLE } catch { $rejected = $true }
if (-not $rejected) { throw 'Direct 2.6.5 production publication accepted' }
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.5 -PublicationMode HIL_ONLY -HilTargetsJson $targets } catch { $rejected = $true }
if (-not $rejected) { throw 'Partial 2.6.5 HIL scope accepted' }
& $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.5 -PublicationMode HIL_ONLY -HilTargetsJson $exact265
$zkt265Marker = Get-Content -LiteralPath (Join-Path $store '2.6.5/.hil-only.json') -Raw | ConvertFrom-Json
if ($zkt265Marker.targets.Count -ne 5 -or $zkt265Marker.application_sha256 -cne ('e'*64)) { throw '2.6.5 HIL marker is incomplete' }
# The TLS memory direct build keeps the same five exact terminals in order.
. (Join-Path $repo 'deploy/add/firmware-2-6-6-hil-scope.ps1')
$exact266 = Get-Content -LiteralPath (Join-Path $repo 'deploy/add/hil-targets-2.6.6.json') -Raw
Assert-Zkt266HilScope -HilTargetsJson $exact266
foreach ($scope in @('', '[]', '{', $targets)) {
    $rejected = $false
    try { Assert-Zkt266HilScope -HilTargetsJson $scope } catch { $rejected = $true }
    if (-not $rejected) { throw 'Invalid 2.6.6 HIL scope accepted' }
}
$zkt266Image = Join-Path $source 'zone-lite-2.6.6.bin'
[IO.File]::WriteAllText($zkt266Image, 'ZKT 2.6.6 fixture, not deployable firmware')
$manifest.version='2.6.6'
$manifest.release_id='zone-lite-2.6.6'
$manifest.image_name='zone-lite-2.6.6.bin'
$manifest.image_sha256=(Get-FileHash $zkt266Image).Hash.ToLowerInvariant()
$manifest.image_size=(Get-Item $zkt266Image).Length
Write-TestManifest
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.6 -PublicationMode AVAILABLE } catch { $rejected = $true }
if (-not $rejected) { throw 'Direct 2.6.6 production publication accepted' }
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.6 -PublicationMode HIL_ONLY -HilTargetsJson $targets } catch { $rejected = $true }
if (-not $rejected) { throw 'Partial 2.6.6 HIL scope accepted' }
& $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.6 -PublicationMode HIL_ONLY -HilTargetsJson $exact266
$zkt266Marker = Get-Content -LiteralPath (Join-Path $store '2.6.6/.hil-only.json') -Raw | ConvertFrom-Json
if ($zkt266Marker.targets.Count -ne 5 -or $zkt266Marker.application_sha256 -cne ('e'*64)) { throw '2.6.6 HIL marker is incomplete' }
# Storage fault source diagnostics and the fail-closed boot gate retain the same five exact terminals.
. (Join-Path $repo 'deploy/add/firmware-2-6-7-hil-scope.ps1')
$exact267 = Get-Content -LiteralPath (Join-Path $repo 'deploy/add/hil-targets-2.6.7.json') -Raw
Assert-Zkt267HilScope -HilTargetsJson $exact267
foreach ($scope in @('', '[]', '{', $targets)) {
    $rejected = $false
    try { Assert-Zkt267HilScope -HilTargetsJson $scope } catch { $rejected = $true }
    if (-not $rejected) { throw 'Invalid 2.6.7 HIL scope accepted' }
}
$zkt267Image = Join-Path $source 'zone-lite-2.6.7.bin'
[IO.File]::WriteAllText($zkt267Image, 'ZKT 2.6.7 fixture, not deployable firmware')
$manifest.version='2.6.7'
$manifest.release_id='zone-lite-2.6.7'
$manifest.image_name='zone-lite-2.6.7.bin'
$manifest.image_sha256=(Get-FileHash $zkt267Image).Hash.ToLowerInvariant()
$manifest.image_size=(Get-Item $zkt267Image).Length
Write-TestManifest
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.7 -PublicationMode AVAILABLE } catch { $rejected = $true }
if (-not $rejected) { throw 'Direct 2.6.7 production publication accepted' }
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.7 -PublicationMode HIL_ONLY -HilTargetsJson $targets } catch { $rejected = $true }
if (-not $rejected) { throw 'Partial 2.6.7 HIL scope accepted' }
& $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.7 -PublicationMode HIL_ONLY -HilTargetsJson $exact267
$zkt267Marker = Get-Content -LiteralPath (Join-Path $store '2.6.7/.hil-only.json') -Raw | ConvertFrom-Json
if ($zkt267Marker.targets.Count -ne 5 -or $zkt267Marker.application_sha256 -cne ('e'*64)) { throw '2.6.7 HIL marker is incomplete' }
# Catalog admission diagnostics and the fail-closed boot gate retain the same five exact terminals.
. (Join-Path $repo 'deploy/add/firmware-2-6-8-hil-scope.ps1')
$exact268 = Get-Content -LiteralPath (Join-Path $repo 'deploy/add/hil-targets-2.6.8.json') -Raw
Assert-Zkt268HilScope -HilTargetsJson $exact268
foreach ($scope in @('', '[]', '{', $targets)) {
    $rejected = $false
    try { Assert-Zkt268HilScope -HilTargetsJson $scope } catch { $rejected = $true }
    if (-not $rejected) { throw 'Invalid 2.6.8 HIL scope accepted' }
}
$zkt268Image = Join-Path $source 'zone-lite-2.6.8.bin'
[IO.File]::WriteAllText($zkt268Image, 'ZKT 2.6.8 fixture, not deployable firmware')
$manifest.version='2.6.8'
$manifest.release_id='zone-lite-2.6.8'
$manifest.image_name='zone-lite-2.6.8.bin'
$manifest.image_sha256=(Get-FileHash $zkt268Image).Hash.ToLowerInvariant()
$manifest.image_size=(Get-Item $zkt268Image).Length
Write-TestManifest
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.8 -PublicationMode AVAILABLE } catch { $rejected = $true }
if (-not $rejected) { throw 'Direct 2.6.8 production publication accepted' }
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.8 -PublicationMode HIL_ONLY -HilTargetsJson $targets } catch { $rejected = $true }
if (-not $rejected) { throw 'Partial 2.6.8 HIL scope accepted' }
& $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.8 -PublicationMode HIL_ONLY -HilTargetsJson $exact268
$zkt268Marker = Get-Content -LiteralPath (Join-Path $store '2.6.8/.hil-only.json') -Raw | ConvertFrom-Json
if ($zkt268Marker.targets.Count -ne 5 -or $zkt268Marker.application_sha256 -cne ('e'*64)) { throw '2.6.8 HIL marker is incomplete' }
# Queue read contention remains retryable while the same five exact terminals stay quarantined.
. (Join-Path $repo 'deploy/add/firmware-2-6-9-hil-scope.ps1')
$exact269 = Get-Content -LiteralPath (Join-Path $repo 'deploy/add/hil-targets-2.6.9.json') -Raw
Assert-Zkt269HilScope -HilTargetsJson $exact269
foreach ($scope in @('', '[]', '{', $targets)) {
    $rejected = $false
    try { Assert-Zkt269HilScope -HilTargetsJson $scope } catch { $rejected = $true }
    if (-not $rejected) { throw 'Invalid 2.6.9 HIL scope accepted' }
}
$zkt269Image = Join-Path $source 'zone-lite-2.6.9.bin'
[IO.File]::WriteAllText($zkt269Image, 'ZKT 2.6.9 fixture, not deployable firmware')
$manifest.version='2.6.9'
$manifest.release_id='zone-lite-2.6.9'
$manifest.image_name='zone-lite-2.6.9.bin'
$manifest.image_sha256=(Get-FileHash $zkt269Image).Hash.ToLowerInvariant()
$manifest.image_size=(Get-Item $zkt269Image).Length
Write-TestManifest
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.9 -PublicationMode AVAILABLE } catch { $rejected = $true }
if (-not $rejected) { throw 'Direct 2.6.9 production publication accepted' }
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.9 -PublicationMode HIL_ONLY -HilTargetsJson $targets } catch { $rejected = $true }
if (-not $rejected) { throw 'Partial 2.6.9 HIL scope accepted' }
& $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.9 -PublicationMode HIL_ONLY -HilTargetsJson $exact269
$zkt269Marker = Get-Content -LiteralPath (Join-Path $store '2.6.9/.hil-only.json') -Raw | ConvertFrom-Json
if ($zkt269Marker.targets.Count -ne 5 -or $zkt269Marker.application_sha256 -cne ('e'*64)) { throw '2.6.9 HIL marker is incomplete' }
# Capacity-pressure patch keeps the exact five terminals quarantined.
. (Join-Path $repo 'deploy/add/firmware-2-6-10-hil-scope.ps1')
$exact2610 = Get-Content -LiteralPath (Join-Path $repo 'deploy/add/hil-targets-2.6.10.json') -Raw
Assert-Zkt2610HilScope -HilTargetsJson $exact2610
foreach ($scope in @('', '[]', '{', $targets)) {
    $rejected = $false
    try { Assert-Zkt2610HilScope -HilTargetsJson $scope } catch { $rejected = $true }
    if (-not $rejected) { throw 'Invalid 2.6.10 HIL scope accepted' }
}
$zkt2610Image = Join-Path $source 'zone-lite-2.6.10.bin'
[IO.File]::WriteAllText($zkt2610Image, 'ZKT 2.6.10 fixture, not deployable firmware')
$manifest.version='2.6.10'
$manifest.release_id='zone-lite-2.6.10'
$manifest.image_name='zone-lite-2.6.10.bin'
$manifest.image_sha256=(Get-FileHash $zkt2610Image).Hash.ToLowerInvariant()
$manifest.image_size=(Get-Item $zkt2610Image).Length
Write-TestManifest
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.10 -PublicationMode AVAILABLE } catch { $rejected = $true }
if (-not $rejected) { throw 'Direct 2.6.10 production publication accepted' }
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.10 -PublicationMode HIL_ONLY -HilTargetsJson $targets } catch { $rejected = $true }
if (-not $rejected) { throw 'Partial 2.6.10 HIL scope accepted' }
& $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.10 -PublicationMode HIL_ONLY -HilTargetsJson $exact2610
$zkt2610Marker = Get-Content -LiteralPath (Join-Path $store '2.6.10/.hil-only.json') -Raw | ConvertFrom-Json
if ($zkt2610Marker.targets.Count -ne 5 -or $zkt2610Marker.application_sha256 -cne ('e'*64)) { throw '2.6.10 HIL marker is incomplete' }
# Persistence diagnostic patch keeps the exact five terminals quarantined.
. (Join-Path $repo 'deploy/add/firmware-2-6-11-hil-scope.ps1')
$exact2611 = Get-Content -LiteralPath (Join-Path $repo 'deploy/add/hil-targets-2.6.11.json') -Raw
Assert-Zkt2611HilScope -HilTargetsJson $exact2611
foreach ($scope in @('', '[]', '{', $targets)) {
    $rejected = $false
    try { Assert-Zkt2611HilScope -HilTargetsJson $scope } catch { $rejected = $true }
    if (-not $rejected) { throw 'Invalid 2.6.11 HIL scope accepted' }
}
$zkt2611Image = Join-Path $source 'zone-lite-2.6.11.bin'
[IO.File]::WriteAllText($zkt2611Image, 'ZKT 2.6.11 fixture, not deployable firmware')
$manifest.version='2.6.11'
$manifest.release_id='zone-lite-2.6.11'
$manifest.image_name='zone-lite-2.6.11.bin'
$manifest.image_sha256=(Get-FileHash $zkt2611Image).Hash.ToLowerInvariant()
$manifest.image_size=(Get-Item $zkt2611Image).Length
Write-TestManifest
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.11 -PublicationMode AVAILABLE } catch { $rejected = $true }
if (-not $rejected) { throw 'Direct 2.6.11 production publication accepted' }
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.11 -PublicationMode HIL_ONLY -HilTargetsJson $targets } catch { $rejected = $true }
if (-not $rejected) { throw 'Partial 2.6.11 HIL scope accepted' }
& $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.11 -PublicationMode HIL_ONLY -HilTargetsJson $exact2611
$zkt2611Marker = Get-Content -LiteralPath (Join-Path $store '2.6.11/.hil-only.json') -Raw | ConvertFrom-Json
if ($zkt2611Marker.targets.Count -ne 5 -or $zkt2611Marker.application_sha256 -cne ('e'*64)) { throw '2.6.11 HIL marker is incomplete' }
# Canonical signing patch keeps the exact five terminals quarantined.
. (Join-Path $repo 'deploy/add/firmware-2-6-12-hil-scope.ps1')
$exact2612 = Get-Content -LiteralPath (Join-Path $repo 'deploy/add/hil-targets-2.6.12.json') -Raw
Assert-Zkt2612HilScope -HilTargetsJson $exact2612
foreach ($scope in @('', '[]', '{', $targets)) {
    $rejected = $false
    try { Assert-Zkt2612HilScope -HilTargetsJson $scope } catch { $rejected = $true }
    if (-not $rejected) { throw 'Invalid 2.6.12 HIL scope accepted' }
}
$zkt2612Image = Join-Path $source 'zone-lite-2.6.12.bin'
[IO.File]::WriteAllText($zkt2612Image, 'ZKT 2.6.12 fixture, not deployable firmware')
$manifest.version='2.6.12'
$manifest.release_id='zone-lite-2.6.12'
$manifest.image_name='zone-lite-2.6.12.bin'
$manifest.image_sha256=(Get-FileHash $zkt2612Image).Hash.ToLowerInvariant()
$manifest.image_size=(Get-Item $zkt2612Image).Length
Write-TestManifest
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.12 -PublicationMode AVAILABLE } catch { $rejected = $true }
if (-not $rejected) { throw 'Direct 2.6.12 production publication accepted' }
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.12 -PublicationMode HIL_ONLY -HilTargetsJson $targets } catch { $rejected = $true }
if (-not $rejected) { throw 'Partial 2.6.12 HIL scope accepted' }
& $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.12 -PublicationMode HIL_ONLY -HilTargetsJson $exact2612
$zkt2612Marker = Get-Content -LiteralPath (Join-Path $store '2.6.12/.hil-only.json') -Raw | ConvertFrom-Json
if ($zkt2612Marker.targets.Count -ne 5 -or $zkt2612Marker.application_sha256 -cne ('e'*64)) { throw '2.6.12 HIL marker is incomplete' }
# Live-frame patch remains scoped to the same five exact HIL devices.
. (Join-Path $repo 'deploy/add/firmware-2-6-13-hil-scope.ps1')
$exact2613 = Get-Content -LiteralPath (Join-Path $repo 'deploy/add/hil-targets-2.6.13.json') -Raw
Assert-Zkt2613HilScope -HilTargetsJson $exact2613
foreach ($scope in @('', '[]', '{', $targets)) {
    $rejected = $false
    try { Assert-Zkt2613HilScope -HilTargetsJson $scope } catch { $rejected = $true }
    if (-not $rejected) { throw 'Invalid 2.6.13 HIL scope accepted' }
}
$zkt2613Image = Join-Path $source 'zone-lite-2.6.13.bin'
[IO.File]::WriteAllText($zkt2613Image, 'ZKT 2.6.13 fixture, not deployable firmware')
$manifest.version='2.6.13'
$manifest.release_id='zone-lite-2.6.13'
$manifest.image_name='zone-lite-2.6.13.bin'
$manifest.image_sha256=(Get-FileHash $zkt2613Image).Hash.ToLowerInvariant()
$manifest.image_size=(Get-Item $zkt2613Image).Length
Write-TestManifest
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.13 -PublicationMode AVAILABLE } catch { $rejected = $true }
if (-not $rejected) { throw 'Direct 2.6.13 production publication accepted' }
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.13 -PublicationMode HIL_ONLY -HilTargetsJson $targets } catch { $rejected = $true }
if (-not $rejected) { throw 'Partial 2.6.13 HIL scope accepted' }
& $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.13 -PublicationMode HIL_ONLY -HilTargetsJson $exact2613
$zkt2613Marker = Get-Content -LiteralPath (Join-Path $store '2.6.13/.hil-only.json') -Raw | ConvertFrom-Json
if ($zkt2613Marker.targets.Count -ne 5 -or $zkt2613Marker.application_sha256 -cne ('e'*64)) { throw '2.6.13 HIL marker is incomplete' }
# Delivery-fault patch remains scoped to the same five exact HIL devices.
. (Join-Path $repo 'deploy/add/firmware-2-6-14-hil-scope.ps1')
$exact2614 = Get-Content -LiteralPath (Join-Path $repo 'deploy/add/hil-targets-2.6.14.json') -Raw
Assert-Zkt2614HilScope -HilTargetsJson $exact2614
foreach ($scope in @('', '[]', '{', $targets)) {
    $rejected = $false
    try { Assert-Zkt2614HilScope -HilTargetsJson $scope } catch { $rejected = $true }
    if (-not $rejected) { throw 'Invalid 2.6.14 HIL scope accepted' }
}
$zkt2614Image = Join-Path $source 'zone-lite-2.6.14.bin'
[IO.File]::WriteAllText($zkt2614Image, 'ZKT 2.6.14 fixture, not deployable firmware')
$manifest.version='2.6.14'
$manifest.release_id='zone-lite-2.6.14'
$manifest.image_name='zone-lite-2.6.14.bin'
$manifest.image_sha256=(Get-FileHash $zkt2614Image).Hash.ToLowerInvariant()
$manifest.image_size=(Get-Item $zkt2614Image).Length
Write-TestManifest
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.14 -PublicationMode AVAILABLE } catch { $rejected = $true }
if (-not $rejected) { throw 'Direct 2.6.14 production publication accepted' }
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.14 -PublicationMode HIL_ONLY -HilTargetsJson $targets } catch { $rejected = $true }
if (-not $rejected) { throw 'Partial 2.6.14 HIL scope accepted' }
& $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.14 -PublicationMode HIL_ONLY -HilTargetsJson $exact2614
$zkt2614Marker = Get-Content -LiteralPath (Join-Path $store '2.6.14/.hil-only.json') -Raw | ConvertFrom-Json
if ($zkt2614Marker.targets.Count -ne 5 -or $zkt2614Marker.application_sha256 -cne ('e'*64)) { throw '2.6.14 HIL marker is incomplete' }
# Lock-contention patch remains scoped to the same five exact HIL devices.
. (Join-Path $repo 'deploy/add/firmware-2-6-15-hil-scope.ps1')
$exact2615 = Get-Content -LiteralPath (Join-Path $repo 'deploy/add/hil-targets-2.6.15.json') -Raw
Assert-Zkt2615HilScope -HilTargetsJson $exact2615
foreach ($scope in @('', '[]', '{', $targets)) {
    $rejected = $false
    try { Assert-Zkt2615HilScope -HilTargetsJson $scope } catch { $rejected = $true }
    if (-not $rejected) { throw 'Invalid 2.6.15 HIL scope accepted' }
}
$zkt2615Image = Join-Path $source 'zone-lite-2.6.15.bin'
[IO.File]::WriteAllText($zkt2615Image, 'ZKT 2.6.15 fixture, not deployable firmware')
$manifest.version='2.6.15'
$manifest.release_id='zone-lite-2.6.15'
$manifest.image_name='zone-lite-2.6.15.bin'
$manifest.image_sha256=(Get-FileHash $zkt2615Image).Hash.ToLowerInvariant()
$manifest.image_size=(Get-Item $zkt2615Image).Length
Write-TestManifest
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.15 -PublicationMode AVAILABLE } catch { $rejected = $true }
if (-not $rejected) { throw 'Direct 2.6.15 production publication accepted' }
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.15 -PublicationMode HIL_ONLY -HilTargetsJson $targets } catch { $rejected = $true }
if (-not $rejected) { throw 'Partial 2.6.15 HIL scope accepted' }
& $publish -SourceDirectory $source -StoreDirectory $store -Version 2.6.15 -PublicationMode HIL_ONLY -HilTargetsJson $exact2615
$zkt2615Marker = Get-Content -LiteralPath (Join-Path $store '2.6.15/.hil-only.json') -Raw | ConvertFrom-Json
if ($zkt2615Marker.targets.Count -ne 5 -or $zkt2615Marker.application_sha256 -cne ('e'*64)) { throw '2.6.15 HIL marker is incomplete' }
# The 2.7 platform, 2.8.0 and 2.8.1 publish only HIL_ONLY, to an exact prefix
# of the signed nationwide scope. 2.7.1 is published last, as before this loop
# existed.
$nationwide = Get-Content -LiteralPath (Join-Path $repo 'deploy/add/hil-targets-zkt-270.json') -Raw
foreach ($platformVersion in @('2.8.1', '2.8.0', '2.7.8', '2.7.7', '2.7.6', '2.7.5', '2.7.4', '2.7.3', '2.7.2', '2.7.1')) {
    $platformImage = Join-Path $source "zone-lite-$platformVersion.bin"
    [IO.File]::WriteAllText($platformImage, "ZKT $platformVersion fixture, not deployable firmware")
    $manifest.version=$platformVersion
    $manifest.release_id="zone-lite-$platformVersion"
    $manifest.image_name="zone-lite-$platformVersion.bin"
    $manifest.image_sha256=(Get-FileHash $platformImage).Hash.ToLowerInvariant()
    $manifest.image_size=(Get-Item $platformImage).Length
    Write-TestManifest
    foreach ($arguments in @(@{ PublicationMode = 'AVAILABLE' }, @{ PublicationMode = 'HIL_ONLY'; HilTargetsJson = $targets },
                             @{ PublicationMode = 'HIL_ONLY'; HilTargetMac = 'a4:cb:8f:d4:66:64' })) {
        $rejected = $false
        try { & $publish -SourceDirectory $source -StoreDirectory $store -Version $platformVersion @arguments } catch { $rejected = $true }
        if (-not $rejected) { throw "Unscoped $platformVersion publication accepted" }
    }
    & $publish -SourceDirectory $source -StoreDirectory $store -Version $platformVersion -PublicationMode HIL_ONLY -HilTargetsJson $nationwide
    $platformMarker = Get-Content -LiteralPath (Join-Path $store "$platformVersion/.hil-only.json") -Raw | ConvertFrom-Json
    if ($platformMarker.targets.Count -ne 17 -or $platformMarker.targets[0].connector_id -cne '2ca9a4c2-5ae4-4330-8d14-840223672897') {
        throw "$platformVersion HIL marker is incomplete"
    }
}
# 2.8.2 may instead reach an exact ordered prefix of the three LHRCENTRAL ESPs
# (MB40-VL/ID terminals with 49-byte records), pinned by hardware ID and
# terminal serial; connector IDs here are synthetic.
. (Join-Path $repo 'deploy/add/firmware-2-8-2-hil-scope.ps1')
$lhrPins = Get-Zkt282LhrcentralPins
if (($lhrPins | ForEach-Object { "$($_.name)=$($_.mac)=$($_.terminal_serial)" }) -join ',' -cne
    'LHRCENTRAL-01=ac:27:6e:a3:44:68=COVP232060159,LHRCENTRAL-02=14:c1:9f:46:97:d0=COVP232060174,LHRCENTRAL-03=a4:cb:8f:d4:55:28=COVP232060177') {
    throw '2.8.2 LHRCENTRAL pins changed'
}
$lhrConnectors = @('0c1e0001-0000-4000-8000-000000000001', '0c1e0002-0000-4000-8000-000000000002', '0c1e0003-0000-4000-8000-000000000003')
function New-LhrcentralRows([int[]]$Indexes) {
    $rows = @()
    foreach ($index in $Indexes) {
        $rows += [pscustomobject][ordered]@{ connector_id = $lhrConnectors[$index]; mac = $lhrPins[$index].mac; terminal_serial = $lhrPins[$index].terminal_serial }
    }
    return ,$rows
}
function ConvertTo-ScopeJson($Rows) { return (ConvertTo-Json -InputObject @($Rows) -Depth 5 -Compress) }
$nationwideRows = ConvertFrom-Json -InputObject $nationwide
$nationwideRows = @($nationwideRows)
# The reviewed KASUR-01 and PATTOKI-01 extension of the published marker is
# never a scope for signing or publication.
$kasurJson = Get-Content -LiteralPath (Join-Path $repo 'deploy/add/hil-targets-2.8.2-kasur-pattoki.json') -Raw
$kasurRows = ConvertFrom-Json -InputObject $kasurJson
$kasurRows = @($kasurRows)
foreach ($accepted in @((ConvertTo-ScopeJson (New-LhrcentralRows @(0))), (ConvertTo-ScopeJson (New-LhrcentralRows @(0, 1))),
                        (ConvertTo-ScopeJson (New-LhrcentralRows @(0, 1, 2))), $nationwide,
                        (ConvertTo-ScopeJson @($nationwideRows[0..1])))) {
    Assert-Zkt282HilScope -HilTargetsJson $accepted
}
$lhrMutations = [ordered]@{
    'order' = (New-LhrcentralRows @(1, 0, 2)); 'gap' = (New-LhrcentralRows @(0, 2)); 'repeat' = (New-LhrcentralRows @(0, 1, 2, 0))
    'later-first' = (New-LhrcentralRows @(1)); 'after-nationwide' = @($nationwideRows[0]) + (New-LhrcentralRows @(0))
    'adhoc' = (ConvertFrom-Json -InputObject $targets)
    'kasur-pattoki' = $kasurRows; 'kasur' = @($kasurRows[0..3]); 'kasur-pattoki-only' = @($kasurRows[3..4])
}
foreach ($mutation in @('serial', 'mac', 'connector-case', 'connector-name', 'connector-repeat', 'extra-key', 'missing-key')) {
    $rows = New-LhrcentralRows @(0, 1, 2)
    switch ($mutation) {
        'serial' { $rows[1].terminal_serial = $lhrPins[2].terminal_serial }
        'mac' { $rows[2].mac = '00:11:22:33:44:55' }
        'connector-case' { $rows[0].connector_id = $rows[0].connector_id.ToUpperInvariant() }
        'connector-name' { $rows[0].connector_id = 'LHRCENTRAL-01' }
        'connector-repeat' { $rows[1].connector_id = $rows[0].connector_id }
        'extra-key' { $rows[0] | Add-Member -MemberType NoteProperty -Name zone_id -Value 'LF-ZONE-LHRCENTRAL-01' }
        'missing-key' { $rows[0] = [pscustomobject][ordered]@{ mac = $rows[0].mac; terminal_serial = $rows[0].terminal_serial } }
    }
    $lhrMutations[$mutation] = $rows
}
foreach ($mutation in $lhrMutations.Keys) {
    $rejected = $false
    try { Assert-Zkt282HilScope -HilTargetsJson (ConvertTo-ScopeJson $lhrMutations[$mutation]) } catch { $rejected = $true }
    if (-not $rejected) { throw "2.8.2 HIL scope accepted $mutation" }
}
foreach ($invalid in @('', '[]', '{}', '["LHRCENTRAL-01"]')) {
    $rejected = $false
    try { Assert-Zkt282HilScope -HilTargetsJson $invalid } catch { $rejected = $true }
    if (-not $rejected) { throw "2.8.2 HIL scope accepted '$invalid'" }
}
$lhrImage = Join-Path $source 'zone-lite-2.8.2.bin'
[IO.File]::WriteAllText($lhrImage, 'ZKT 2.8.2 fixture, not deployable firmware')
$manifest.version='2.8.2'
$manifest.release_id='zone-lite-2.8.2'
$manifest.image_name='zone-lite-2.8.2.bin'
$manifest.image_sha256=(Get-FileHash $lhrImage).Hash.ToLowerInvariant()
$manifest.image_size=(Get-Item $lhrImage).Length
Write-TestManifest
$lhrScope = ConvertTo-ScopeJson (New-LhrcentralRows @(0, 1, 2))
foreach ($arguments in @(@{ PublicationMode = 'AVAILABLE' }, @{ PublicationMode = 'HIL_ONLY'; HilTargetsJson = $targets },
                         @{ PublicationMode = 'HIL_ONLY'; HilTargetMac = 'ac:27:6e:a3:44:68' },
                         @{ PublicationMode = 'HIL_ONLY'; HilTargetsJson = (ConvertTo-ScopeJson $lhrMutations['serial']) },
                         @{ PublicationMode = 'HIL_ONLY'; HilTargetsJson = (ConvertTo-ScopeJson $lhrMutations['order']) },
                         @{ PublicationMode = 'HIL_ONLY'; HilTargetsJson = (ConvertTo-ScopeJson $lhrMutations['kasur']) },
                         @{ PublicationMode = 'HIL_ONLY'; HilTargetsJson = $kasurJson })) {
    $rejected = $false
    try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.8.2 @arguments } catch { $rejected = $true }
    if (-not $rejected) { throw 'Unscoped 2.8.2 publication accepted' }
}
& $publish -SourceDirectory $source -StoreDirectory $store -Version 2.8.2 -PublicationMode HIL_ONLY -HilTargetsJson $lhrScope
$lhrMarker = Get-Content -LiteralPath (Join-Path $store '2.8.2/.hil-only.json') -Raw | ConvertFrom-Json
if (@($lhrMarker.targets).Count -ne 3 -or $lhrMarker.targets[0].mac -cne 'ac:27:6e:a3:44:68' -or
    $lhrMarker.targets[2].terminal_serial -cne 'COVP232060177' -or $lhrMarker.targets[1].connector_id -cne $lhrConnectors[1] -or
    $lhrMarker.application_sha256 -cne ('e'*64)) {
    throw '2.8.2 LHRCENTRAL HIL marker is incomplete'
}
# 2.8.3 may instead reach an exact ordered prefix of the FSDMAIN ESPs (at most
# three; uFace800 terminals with more than 2048 users), pinned the same way;
# connector IDs here are synthetic.
. (Join-Path $repo 'deploy/add/firmware-2-8-3-hil-scope.ps1')
$fsdPins = Get-Zkt283FsdmainPins
if (($fsdPins | ForEach-Object { "$($_.name)=$($_.mac)=$($_.terminal_serial)" }) -join ',' -cne
    'FSDMAIN-01=30:30:f9:17:87:2c=CKPG231060360,FSDMAIN-02=8c:bf:ea:17:95:d0=AF4C204260255,FSDMAIN-03=30:30:f9:1f:90:10=AF4C225060506') {
    throw '2.8.3 FSDMAIN pins changed'
}
function New-FsdmainRows([int[]]$Indexes) {
    $rows = @()
    foreach ($index in $Indexes) {
        $rows += [pscustomobject][ordered]@{ connector_id = $lhrConnectors[$index]; mac = $fsdPins[$index].mac; terminal_serial = $fsdPins[$index].terminal_serial }
    }
    return ,$rows
}
foreach ($accepted in @((ConvertTo-ScopeJson (New-FsdmainRows @(0))), (ConvertTo-ScopeJson (New-FsdmainRows @(0, 1))),
                        $nationwide, (ConvertTo-ScopeJson @($nationwideRows[0..1])))) {
    Assert-Zkt283HilScope -HilTargetsJson $accepted
}
$fsdMutations = [ordered]@{
    'order' = (New-FsdmainRows @(1, 0)); 'repeat' = (New-FsdmainRows @(0, 1, 0)); 'later-first' = (New-FsdmainRows @(1))
    'after-nationwide' = @($nationwideRows[0]) + (New-FsdmainRows @(0)); 'lhrcentral' = (New-LhrcentralRows @(0))
    'adhoc' = (ConvertFrom-Json -InputObject $targets)
    # A distinct third ESP is refused while only two are pinned.
    'third-unpinned' = (New-FsdmainRows @(0, 1)) + @([pscustomobject][ordered]@{
        connector_id = '0c1e0103-0000-4000-8000-000000000003'; mac = '30:30:f9:17:87:03'; terminal_serial = 'CKPG231060363' })
}
foreach ($mutation in @('serial', 'mac', 'connector-case', 'connector-name', 'connector-repeat', 'extra-key', 'missing-key')) {
    $rows = New-FsdmainRows @(0, 1)
    switch ($mutation) {
        'serial' { $rows[1].terminal_serial = $fsdPins[0].terminal_serial }
        'mac' { $rows[1].mac = '00:11:22:33:44:55' }
        'connector-case' { $rows[0].connector_id = $rows[0].connector_id.ToUpperInvariant() }
        'connector-name' { $rows[0].connector_id = 'FSDMAIN-01' }
        'connector-repeat' { $rows[1].connector_id = $rows[0].connector_id }
        'extra-key' { $rows[0] | Add-Member -MemberType NoteProperty -Name zone_id -Value 'LF-ZONE-FSDMAIN-01' }
        'missing-key' { $rows[0] = [pscustomobject][ordered]@{ mac = $rows[0].mac; terminal_serial = $rows[0].terminal_serial } }
    }
    $fsdMutations[$mutation] = $rows
}
foreach ($mutation in $fsdMutations.Keys) {
    $rejected = $false
    try { Assert-Zkt283HilScope -HilTargetsJson (ConvertTo-ScopeJson $fsdMutations[$mutation]) } catch { $rejected = $true }
    if (-not $rejected) { throw "2.8.3 HIL scope accepted $mutation" }
}
foreach ($invalid in @('', '[]', '{}', '["FSDMAIN-01"]')) {
    $rejected = $false
    try { Assert-Zkt283HilScope -HilTargetsJson $invalid } catch { $rejected = $true }
    if (-not $rejected) { throw "2.8.3 HIL scope accepted '$invalid'" }
}
# 2.8.2 never reaches the FSDMAIN ESPs.
$rejected = $false
try { Assert-Zkt282HilScope -HilTargetsJson (ConvertTo-ScopeJson (New-FsdmainRows @(0))) } catch { $rejected = $true }
if (-not $rejected) { throw '2.8.2 HIL scope accepted an FSDMAIN ESP' }
$fsdImage = Join-Path $source 'zone-lite-2.8.3.bin'
[IO.File]::WriteAllText($fsdImage, 'ZKT 2.8.3 fixture, not deployable firmware')
$manifest.version='2.8.3'
$manifest.release_id='zone-lite-2.8.3'
$manifest.image_name='zone-lite-2.8.3.bin'
$manifest.image_sha256=(Get-FileHash $fsdImage).Hash.ToLowerInvariant()
$manifest.image_size=(Get-Item $fsdImage).Length
Write-TestManifest
$fsdScope = ConvertTo-ScopeJson (New-FsdmainRows @(0, 1))
foreach ($arguments in @(@{ PublicationMode = 'AVAILABLE' }, @{ PublicationMode = 'HIL_ONLY'; HilTargetsJson = $targets },
                         @{ PublicationMode = 'HIL_ONLY'; HilTargetMac = '30:30:f9:17:87:2c' },
                         @{ PublicationMode = 'HIL_ONLY'; HilTargetsJson = $lhrScope },
                         @{ PublicationMode = 'HIL_ONLY'; HilTargetsJson = (ConvertTo-ScopeJson $fsdMutations['serial']) },
                         @{ PublicationMode = 'HIL_ONLY'; HilTargetsJson = (ConvertTo-ScopeJson $fsdMutations['order']) })) {
    $rejected = $false
    try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.8.3 @arguments } catch { $rejected = $true }
    if (-not $rejected) { throw 'Unscoped 2.8.3 publication accepted' }
}
& $publish -SourceDirectory $source -StoreDirectory $store -Version 2.8.3 -PublicationMode HIL_ONLY -HilTargetsJson $fsdScope
$fsdMarker = Get-Content -LiteralPath (Join-Path $store '2.8.3/.hil-only.json') -Raw | ConvertFrom-Json
if (@($fsdMarker.targets).Count -ne 2 -or $fsdMarker.targets[0].mac -cne '30:30:f9:17:87:2c' -or
    $fsdMarker.targets[1].terminal_serial -cne 'AF4C204260255' -or $fsdMarker.targets[1].connector_id -cne $lhrConnectors[1] -or
    $fsdMarker.application_sha256 -cne ('e'*64)) {
    throw '2.8.3 FSDMAIN HIL marker is incomplete'
}
# The later BLD5 extension changes only the quarantine marker of the exact
# already published image; it cannot authorize another image or device.
. (Join-Path $repo 'deploy/add/firmware-2-6-15-bld5-hil-scope.ps1')
$bld5Arguments = @{
    ExpectedGitSha = 'a88998346d5b1ce1ddf4d19e3963b7245e46633b'
    ExpectedImageSha256 = 'e2a2167fca307d73dbeb495bcc26baa535591794066b02a3de2848589c28887f'
    ExpectedApplicationSha256 = '832c0c3d8dac6e41d7cd0a9d4fbe4508e4f66982fa5ddeceaca4dc5adcbd80d6'
    ExistingTargetsJson = $exact2615
    ExtendedTargetsJson = Get-Content -LiteralPath (Join-Path $repo 'deploy/add/hil-targets-2.6.15-bld5.json') -Raw
}
Assert-Zkt2615Bld5HilExtension @bld5Arguments
foreach ($field in @('ExpectedGitSha', 'ExpectedImageSha256', 'ExpectedApplicationSha256')) {
    $changed = $bld5Arguments.Clone()
    $changed[$field] = '0' * $changed[$field].Length
    $rejected = $false
    try { Assert-Zkt2615Bld5HilExtension @changed } catch { $rejected = $true }
    if (-not $rejected) { throw "BLD5 extension accepted changed $field" }
}
foreach ($field in @('connector_id', 'mac', 'terminal_serial')) {
    $changed = $bld5Arguments.Clone()
    $changedTargets = ConvertFrom-Json -InputObject $changed.ExtendedTargetsJson
    $changedTargets = @($changedTargets)
    $changedTargets[5].$field = 'replacement'
    $changed.ExtendedTargetsJson = ConvertTo-Json -InputObject $changedTargets -Depth 5 -Compress
    $rejected = $false
    try { Assert-Zkt2615Bld5HilExtension @changed } catch { $rejected = $true }
    if (-not $rejected) { throw "BLD5 extension accepted changed $field" }
}
# City extension retains the published six and appends only the reviewed eight.
. (Join-Path $repo 'deploy/add/firmware-2-6-15-city-hil-scope.ps1')
$cityArguments = $bld5Arguments.Clone()
$cityArguments.ExistingTargetsJson = $bld5Arguments.ExtendedTargetsJson
$cityArguments.ExtendedTargetsJson = Get-Content -LiteralPath (Join-Path $repo 'deploy/add/hil-targets-2.6.15-cities.json') -Raw
Assert-Zkt2615CityHilExtension @cityArguments
foreach ($field in @('ExpectedGitSha', 'ExpectedImageSha256', 'ExpectedApplicationSha256')) {
    $changed = $cityArguments.Clone()
    $changed[$field] = '0' * $changed[$field].Length
    $rejected = $false
    try { Assert-Zkt2615CityHilExtension @changed } catch { $rejected = $true }
    if (-not $rejected) { throw "City extension accepted changed $field" }
}
foreach ($mutation in @('prefix', 'connector', 'mac', 'serial', 'order', 'missing', 'extra', 'extra-key')) {
    $changed = $cityArguments.Clone()
    $changedTargets = ConvertFrom-Json -InputObject $changed.ExtendedTargetsJson
    $changedTargets = @($changedTargets)
    switch ($mutation) {
        'prefix' { $changedTargets[5].terminal_serial = 'replacement' }
        'connector' { $changedTargets[6].connector_id = 'replacement' }
        'mac' { $changedTargets[6].mac = '00:11:22:33:44:55' }
        'serial' { $changedTargets[6].terminal_serial = 'replacement' }
        'order' { $saved = $changedTargets[6]; $changedTargets[6] = $changedTargets[7]; $changedTargets[7] = $saved }
        'missing' { $changedTargets = @($changedTargets[0..12]) }
        'extra' { $changedTargets = @($changedTargets) + @($changedTargets[13]) }
        'extra-key' { $changedTargets[6] | Add-Member -MemberType NoteProperty -Name display_name -Value 'Faisalabad' }
    }
    $changed.ExtendedTargetsJson = ConvertTo-Json -InputObject $changedTargets -Depth 5 -Compress
    $rejected = $false
    try { Assert-Zkt2615CityHilExtension @changed } catch { $rejected = $true }
    if (-not $rejected) { throw "City extension accepted $mutation" }
}
# The ZONE-BLD9-01 K50 extension appends one reviewed device to the marker of
# the immutable signed 2.7.4; the signed nationwide 17 stay first and complete.
. (Join-Path $repo 'deploy/add/firmware-2-7-4-bld9-k50-hil-scope.ps1')
$k50Json = Get-Content -LiteralPath (Join-Path $repo 'deploy/add/hil-targets-2.7.4-bld9-k50.json') -Raw
$k50Arguments = @{
    ExpectedGitSha = '87e14fe6e9756cd65a27e64ac1a7420fe35aa816'
    ExpectedImageSha256 = '9a3e2226b7abff11cc264472356c186d3b9cce87a0df059aeb0a9965f1f095c5'
    ExpectedApplicationSha256 = '3e4bb613ab046df5ad29e4a1ab37fd801e1778e6b0d2c41c6604fe75bbea2fac'
    ExistingTargetsJson = $nationwide
    ExtendedTargetsJson = $k50Json
}
Assert-Zkt274Bld9K50HilExtension @k50Arguments
foreach ($field in @('ExpectedGitSha', 'ExpectedImageSha256', 'ExpectedApplicationSha256')) {
    $changed = $k50Arguments.Clone()
    $changed[$field] = '0' * $changed[$field].Length
    $rejected = $false
    try { Assert-Zkt274Bld9K50HilExtension @changed } catch { $rejected = $true }
    if (-not $rejected) { throw "K50 extension accepted changed $field" }
}
$nationwideTargets = ConvertFrom-Json -InputObject $nationwide
$nationwideTargets = @($nationwideTargets)
foreach ($mutation in @('existing-prefix', 'prefix', 'connector', 'mac', 'serial', 'order', 'missing', 'extra', 'extra-key', 'k50-only')) {
    $changed = $k50Arguments.Clone()
    $changedTargets = ConvertFrom-Json -InputObject $changed.ExtendedTargetsJson
    $changedTargets = @($changedTargets)
    switch ($mutation) {
        'existing-prefix' { $changed.ExistingTargetsJson = ConvertTo-Json -InputObject @($nationwideTargets[0..15]) -Depth 5 -Compress }
        'prefix' { $changedTargets[16].terminal_serial = 'replacement' }
        'connector' { $changedTargets[17].connector_id = 'replacement' }
        'mac' { $changedTargets[17].mac = '00:11:22:33:44:55' }
        'serial' { $changedTargets[17].terminal_serial = 'replacement' }
        'order' { $saved = $changedTargets[16]; $changedTargets[16] = $changedTargets[17]; $changedTargets[17] = $saved }
        'missing' { $changedTargets = @($changedTargets[0..16]) }
        'extra' { $changedTargets = @($changedTargets) + @([pscustomobject]@{connector_id='replacement';mac='00:11:22:33:44:55';terminal_serial='replacement'}) }
        'extra-key' { $changedTargets[17] | Add-Member -MemberType NoteProperty -Name display_name -Value 'ZONE-BLD9-01' }
        'k50-only' { $changedTargets = @($changedTargets[17]) }
    }
    if ($mutation -ne 'existing-prefix') { $changed.ExtendedTargetsJson = ConvertTo-Json -InputObject $changedTargets -Depth 5 -Compress }
    $rejected = $false
    try { Assert-Zkt274Bld9K50HilExtension @changed } catch { $rejected = $true }
    if (-not $rejected) { throw "K50 extension accepted $mutation" }
}
# The real extension refuses any other 2.7.4 bytes or platform version before
# the published marker changes.
$k50Marker = Join-Path $store '2.7.4/.hil-only.json'
$k50MarkerHash = (Get-FileHash -LiteralPath $k50Marker).Hash
$publishedK50 = Get-Content -LiteralPath (Join-Path $store '2.7.4/manifest.json') -Raw | ConvertFrom-Json
foreach ($identity in @(
    @{ Version = '2.7.4'; ExpectedGitSha = $publishedK50.git_sha; ExpectedImageSha256 = $publishedK50.image_sha256; ExpectedApplicationSha256 = $publishedK50.application_sha256 },
    @{ Version = '2.7.4'; ExpectedGitSha = $k50Arguments.ExpectedGitSha; ExpectedImageSha256 = $k50Arguments.ExpectedImageSha256; ExpectedApplicationSha256 = $k50Arguments.ExpectedApplicationSha256 },
    @{ Version = '2.7.3'; ExpectedGitSha = $k50Arguments.ExpectedGitSha; ExpectedImageSha256 = $k50Arguments.ExpectedImageSha256; ExpectedApplicationSha256 = $k50Arguments.ExpectedApplicationSha256 })) {
    $rejected = $false
    try {
        & (Join-Path $repo 'deploy/add/extend-ordered-hil-scope.ps1') -StoreDirectory $store @identity `
            -ExistingTargetsJson $nationwide -ExtendedTargetsJson $k50Json -PreviewOnly
    } catch { $rejected = $true }
    if (-not $rejected) { throw "K50 extension accepted $($identity.Version) $($identity.ExpectedGitSha)" }
}
if ((Get-FileHash -LiteralPath $k50Marker).Hash -cne $k50MarkerHash) { throw 'Refused K50 extension changed the 2.7.4 marker' }
# The KASUR-01 and PATTOKI-01 extension appends two reviewed ESPs to the marker
# of the immutable signed 2.8.2; the three LHRCENTRAL ESPs stay first.
. (Join-Path $repo 'deploy/add/firmware-2-8-2-kasur-pattoki-hil-scope.ps1')
$kasurArguments = @{
    ExpectedGitSha = '6bd7ab71befd0ce7582b479b51a2ce26e64f75b7'
    ExpectedImageSha256 = 'cefd609f97bb5bd9fc3f58646dad3879a444e86dc8279d8927021624ee26651f'
    ExpectedApplicationSha256 = 'c5e0ea1011ee4afe4e7b59726a11f4f5f2468c63551bb3c18769223238566f41'
    ExistingTargetsJson = (ConvertTo-ScopeJson @($kasurRows[0..2]))
    ExtendedTargetsJson = $kasurJson
}
Assert-Zkt282KasurPattokiHilExtension @kasurArguments
foreach ($field in @('ExpectedGitSha', 'ExpectedImageSha256', 'ExpectedApplicationSha256')) {
    $changed = $kasurArguments.Clone()
    $changed[$field] = '0' * $changed[$field].Length
    $rejected = $false
    try { Assert-Zkt282KasurPattokiHilExtension @changed } catch { $rejected = $true }
    if (-not $rejected) { throw "KASUR-01 and PATTOKI-01 extension accepted changed $field" }
}
foreach ($mutation in @('existing-prefix', 'existing-connector', 'prefix', 'connector', 'mac', 'mac-case', 'serial', 'order', 'missing', 'repeat', 'extra', 'extra-key', 'new-only')) {
    $changed = $kasurArguments.Clone()
    $changedTargets = ConvertFrom-Json -InputObject $kasurJson
    $changedTargets = @($changedTargets)
    $existingTargets = @($changedTargets[0..2])
    switch ($mutation) {
        'existing-prefix' { $existingTargets = @($changedTargets[0..1]) }
        'existing-connector' { $existingTargets = (New-LhrcentralRows @(0, 1, 2)) }
        'prefix' { $changedTargets[2].connector_id = $lhrConnectors[2] }
        'connector' { $changedTargets[3].connector_id = $lhrConnectors[0] }
        'mac' { $changedTargets[3].mac = '00:11:22:33:44:55' }
        'mac-case' { $changedTargets[4].mac = $changedTargets[4].mac.ToUpperInvariant() }
        'serial' { $changedTargets[4].terminal_serial = 'replacement' }
        'order' { $saved = $changedTargets[3]; $changedTargets[3] = $changedTargets[4]; $changedTargets[4] = $saved }
        'missing' { $changedTargets = @($changedTargets[0..3]) }
        'repeat' { $changedTargets[4] = $changedTargets[3] }
        'extra' { $changedTargets = @($changedTargets) + @([pscustomobject]@{connector_id='replacement';mac='00:11:22:33:44:55';terminal_serial='replacement'}) }
        'extra-key' { $changedTargets[3] | Add-Member -MemberType NoteProperty -Name display_name -Value 'KASUR-01' }
        'new-only' { $changedTargets = @($changedTargets[3..4]) }
    }
    if ($mutation -in @('existing-prefix', 'existing-connector')) { $changed.ExistingTargetsJson = ConvertTo-ScopeJson $existingTargets }
    else { $changed.ExtendedTargetsJson = ConvertTo-ScopeJson $changedTargets }
    $rejected = $false
    try { Assert-Zkt282KasurPattokiHilExtension @changed } catch { $rejected = $true }
    if (-not $rejected) { throw "KASUR-01 and PATTOKI-01 extension accepted $mutation" }
}
# The real extension refuses any other 2.8.2 bytes or platform version before
# the published marker changes.
$kasurMarker = Join-Path $store '2.8.2/.hil-only.json'
$kasurMarkerHash = (Get-FileHash -LiteralPath $kasurMarker).Hash
$publishedKasur = Get-Content -LiteralPath (Join-Path $store '2.8.2/manifest.json') -Raw | ConvertFrom-Json
foreach ($identity in @(
    @{ Version = '2.8.2'; ExpectedGitSha = $publishedKasur.git_sha; ExpectedImageSha256 = $publishedKasur.image_sha256; ExpectedApplicationSha256 = $publishedKasur.application_sha256 },
    @{ Version = '2.8.2'; ExpectedGitSha = $kasurArguments.ExpectedGitSha; ExpectedImageSha256 = $kasurArguments.ExpectedImageSha256; ExpectedApplicationSha256 = $kasurArguments.ExpectedApplicationSha256 },
    @{ Version = '2.8.1'; ExpectedGitSha = $kasurArguments.ExpectedGitSha; ExpectedImageSha256 = $kasurArguments.ExpectedImageSha256; ExpectedApplicationSha256 = $kasurArguments.ExpectedApplicationSha256 },
    @{ Version = '2.8.3'; ExpectedGitSha = $kasurArguments.ExpectedGitSha; ExpectedImageSha256 = $kasurArguments.ExpectedImageSha256; ExpectedApplicationSha256 = $kasurArguments.ExpectedApplicationSha256 })) {
    $rejected = $false
    try {
        & (Join-Path $repo 'deploy/add/extend-ordered-hil-scope.ps1') -StoreDirectory $store @identity `
            -ExistingTargetsJson $kasurArguments.ExistingTargetsJson -ExtendedTargetsJson $kasurJson -PreviewOnly
    } catch { $rejected = $true }
    if (-not $rejected) { throw "KASUR-01 and PATTOKI-01 extension accepted $($identity.Version) $($identity.ExpectedGitSha)" }
}
if ((Get-FileHash -LiteralPath $kasurMarker).Hash -cne $kasurMarkerHash) { throw 'Refused KASUR-01 and PATTOKI-01 extension changed the 2.8.2 marker' }
# Family-labelled Hikvision bytes use a separate immutable package identity.
$hikImage = Join-Path $source 'zone-lite-hikvision-3.1.0.bin'
[IO.File]::WriteAllText($hikImage, 'Hikvision fixture, not deployable firmware')
$manifest = @{version='3.1.0';firmware_family='hikvision';project_name='zone_lite_hikvision';release_id='zone-lite-hikvision-3.1.0';image_name='zone-lite-hikvision-3.1.0.bin';image_sha256=(Get-FileHash $hikImage).Hash.ToLowerInvariant();image_size=(Get-Item $hikImage).Length;git_sha=('b'*40);application_sha256=('d'*64)}
Write-TestManifest
& $publish -SourceDirectory $source -StoreDirectory $store -Version 3.1.0 -PublicationMode HIL_ONLY -HilTargetMac 'ac:27:6e:a4:e9:74'
if (-not (Test-Path (Join-Path $store '3.1.0/zone-lite-hikvision-3.1.0.bin'))) { throw 'Hikvision labelled image missing' }
$manifest.image_name='zone-lite-3.1.0.bin'
Write-TestManifest
$rejected=$false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 3.1.0 -PublicationMode HIL_ONLY -HilTargetMac 'ac:27:6e:a4:e9:74' } catch { $rejected=$true }
if (-not $rejected) { throw 'Mislabelled Hikvision image accepted' }
# Experimental bridge publication requires connector, ESP and terminal identity;
# neither publication nor promotion may remove quarantine from these bytes.
$bridgeImage = Join-Path $source "zone-lite-$BridgeVersion.bin"
[IO.File]::WriteAllText($bridgeImage, 'Bridge fixture, not deployable firmware')
$manifest = @{version=$BridgeVersion;firmware_family='zkt';project_name='zone_lite';release_id="zone-lite-$BridgeVersion";image_name="zone-lite-$BridgeVersion.bin";image_sha256=(Get-FileHash $bridgeImage).Hash.ToLowerInvariant();image_size=(Get-Item $bridgeImage).Length;git_sha=('a'*40);application_sha256=('d'*64);release_channel='EXPERIMENTAL_HIL_ONLY';queue_storage=$bridgeContract}
. (Join-Path $repo 'deploy/add/journal-hil-scope.ps1')
$journalTargets = Get-JournalHilScope
$manifest.hil_targets = $journalTargets
$journalScope = ConvertTo-Json -InputObject @($journalTargets[0]) -Depth 5 -Compress
foreach ($count in 1..17) {
    Assert-JournalHilScope -TargetsJson (ConvertTo-Json -InputObject @($journalTargets[0..($count-1)]) -Depth 5 -Compress)
}
foreach ($bad in @('[]', $targets, (ConvertTo-Json -InputObject @($journalTargets[1], $journalTargets[0]) -Depth 5 -Compress))) {
    $rejected = $false
    try { Assert-JournalHilScope -TargetsJson $bad } catch { $rejected = $true }
    if (-not $rejected) { throw 'Journal scope accepted unreviewed target identities or order' }
}
Write-TestManifest
foreach ($mode in @('AVAILABLE', 'HIL_ONLY')) {
    $rejected = $false
    try {
        if ($mode -eq 'AVAILABLE') {
            & $publish -SourceDirectory $source -StoreDirectory $store -Version $BridgeVersion -PublicationMode $mode
        } else {
            & $publish -SourceDirectory $source -StoreDirectory $store -Version $BridgeVersion -PublicationMode $mode -HilTargetMac '00:11:22:33:44:55'
        }
    } catch { $rejected = $true }
    if (-not $rejected) { throw 'Experimental publication bypassed ordered HIL quarantine' }
}
if (Test-Path (Join-Path $store $BridgeVersion)) { throw 'Rejected bridge publication left a release' }
& $publish -SourceDirectory $source -StoreDirectory $store -Version $BridgeVersion -PublicationMode HIL_ONLY -HilTargetsJson $journalScope
$bridgeScopePath = Join-Path $store "$BridgeVersion/.hil-only.json"
$bridgeScopeBefore = [IO.File]::ReadAllText($bridgeScopePath)
$bridgeOutput = Join-Path $root 'bridge-promotion-output'
$rejected = $false
try {
    & (Join-Path $repo 'deploy/add/promote-firmware.ps1') -StoreDirectory $store -Version $BridgeVersion -GitSha ('a'*40) -OutputDirectory $bridgeOutput
} catch { $rejected = $true }
if (-not $rejected -or (Test-Path $bridgeOutput) -or
    [IO.File]::ReadAllText($bridgeScopePath) -cne $bridgeScopeBefore) {
    throw 'Experimental promotion changed the quarantine or produced output'
}
$fullJournalScope = ConvertTo-Json -InputObject $journalTargets -Depth 5 -Compress
$bridgeArguments = @{
    StoreDirectory=$store; Version=$BridgeVersion; ExpectedGitSha=('a'*40)
    ExpectedImageSha256=[string]$manifest.image_sha256; ExpectedApplicationSha256=('d'*64)
    ExistingTargetsJson=$journalScope; ExtendedTargetsJson=$fullJournalScope
}
& $extend @bridgeArguments -PreviewOnly
if ([IO.File]::ReadAllText($bridgeScopePath) -cne $bridgeScopeBefore) { throw 'Journal preview changed quarantine' }
& $extend @bridgeArguments
$expandedBridge = Get-Content $bridgeScopePath -Raw | ConvertFrom-Json
if ($expandedBridge.targets.Count -ne 17) { throw 'Journal scope expansion lost a nationwide target' }
if ((Get-FileHash (Join-Path $store "$BridgeVersion/zone-lite-$BridgeVersion.bin")).Hash.ToLowerInvariant() -cne $manifest.image_sha256) {
    throw 'Journal expansion changed signed image bytes'
}
# The writer remains quarantined even if its experimental tag is removed.
$writerImage = Join-Path $source 'zone-lite-2.7.0.bin'
[IO.File]::WriteAllText($writerImage, 'Writer fixture, not deployable firmware')
$manifest = @{version='2.7.0';firmware_family='zkt';project_name='zone_lite';release_id='zone-lite-2.7.0';image_name='zone-lite-2.7.0.bin';image_sha256=(Get-FileHash $writerImage).Hash.ToLowerInvariant();image_size=(Get-Item $writerImage).Length;git_sha=('a'*40);application_sha256=('d'*64);queue_storage=$writerContract;runtime_profile='ZKT_JOURNAL_V1';minimum_bootstrap_version='2.6.17';hil_targets=$journalTargets}
foreach ($channel in @('', 'AVAILABLE', 'EXPERIMENTAL_HIL_ONLY')) {
    $manifest.release_channel = $channel
    Write-TestManifest
    $rejected = $false
    try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.7.0 -PublicationMode AVAILABLE } catch { $rejected = $true }
    if (-not $rejected) { throw 'Writer publication escaped quarantine' }
}
if (Test-Path (Join-Path $store '2.7.0')) { throw 'Rejected writer publication left release files' }
Write-TestManifest
$rejected = $false
try { & $publish -SourceDirectory $source -StoreDirectory $store -Version 2.7.0 -PublicationMode HIL_ONLY -HilTargetsJson $journalScope } catch { $rejected = $true }
if (-not $rejected) { throw 'Historical V4 writer was admitted for new publication' }
if (Test-Path (Join-Path $store '2.7.0')) { throw 'Rejected historical writer left release files' }
Write-Host 'Publication regression tests passed'

} finally {
    if (Test-Path $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}
