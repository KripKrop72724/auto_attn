<#
Tests of the nightly ADD backup. They need no Docker, no database and no administrator
rights, and run in Windows PowerShell 5.1 and in PowerShell 7:
    powershell -NoProfile -ExecutionPolicy Bypass -File tests\test-backup.ps1
Exit code 1 means that at least one check failed.
#>
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'

$source = Split-Path -Parent $PSScriptRoot
. (Join-Path $source 'backup-core.ps1')
$onWindows = $env:OS -eq 'Windows_NT'
$counts = @{ Passed = 0; Failed = 0 }

function Assert-True($Condition, [string]$What) {
    if ($Condition) { $counts.Passed++; Write-Host "ok      $What"; return }
    $counts.Failed++
    Write-Host "FAILED  $What"
}
function Assert-Same($Expected, $Actual, [string]$What) {
    $same = ([string]$Expected) -ceq ([string]$Actual)
    if (-not $same) { $What = '{0} (expected "{1}", got "{2}")' -f $What, $Expected, $Actual }
    Assert-True $same $What
}
function Assert-List([string[]]$Expected, [string[]]$Actual, [string]$What) {
    Assert-Same ($Expected -join ', ') ($Actual -join ', ') $What
}
function Assert-Fails([scriptblock]$Action, [string]$Pattern, [string]$What) {
    $message = $null
    try { [void](& $Action) } catch { $message = Get-BackupErrorText $_ }
    if ($null -eq $message) { Assert-True $false "$What (nothing was thrown)" }
    elseif ($message -match $Pattern) { Assert-True $true $What }
    else { Assert-True $false "$What (said: $message)" }
}
function New-Utc([int]$Day, [int]$Hour = 0) { return New-Object DateTime(2026, 12, $Day, $Hour, 0, 0, ([DateTimeKind]::Utc)) }

# --- names and stamps -------------------------------------------------------------------
$moment = New-Object DateTime(2026, 12, 21, 20, 30, 5, ([DateTimeKind]::Utc))
$stamp = New-BackupStamp $moment
Assert-Same '20261221T203005Z' $stamp 'a stamp is UTC time in a fixed form'
Assert-Same $moment.Ticks (ConvertFrom-BackupStamp $stamp).Ticks 'a stamp turns back into the same time'
Assert-Same 'add-20261221T203005Z.dump' (Get-BackupFileName $stamp) 'name of a backup'
Assert-Same '/tmp/add-nightly-20261221T203005Z.dump' (Get-BackupContainerDump $stamp) 'name of the dump inside the container'
Assert-Same 'add-restore-proof-20261221T203005Z' (Get-BackupProofName $stamp) 'name of the test container'
foreach ($bad in @('', '20261321T203005Z', '20261221T253005Z', '20261221T203005z', '20261221T203005', ' 20261221T203005Z', "20261221T203005Z`n")) {
    Assert-True ($null -eq (ConvertFrom-BackupStamp $bad)) "not a stamp: '$($bad.Trim())' with length $($bad.Length)"
}
Assert-Same $moment.Ticks (Get-BackupFileTime 'add-20261221T203005Z.dump').Ticks 'the time is read from the name'
$foreign = @(
    'add-20261221T203005Z.dump.partial', 'add-20261221T203005Z.dump.bak', 'ADD-20261221T203005Z.dump', 'add-20261221T203005Z.DUMP',
    'xadd-20261221T203005Z.dump', 'add-20261221.dump', 'add-20269921T203005Z.dump', 'attendance-devices-20261221T203005Z.dump', 'add-env.bak', 'notes.txt', ''
)
foreach ($name in $foreign) { Assert-True ($null -eq (Get-BackupFileTime $name)) "not a backup of ours: '$name'" }

Assert-True (Test-BackupContainerPath '/tmp/add-now.dump') 'a plain container path is accepted'
foreach ($bad in @('', 'tmp/x.dump', '/tmp/x y.dump', '/tmp/x;rm', '/tmp/$(id)', '/tmp/../etc/passwd', "/tmp/x`n")) {
    Assert-True (-not (Test-BackupContainerPath $bad)) "an unsafe container path is refused: '$($bad.Trim())'"
}
Assert-True (Test-BackupOwnContainerDump '/tmp/add-nightly-20261221T203005Z.dump') 'our own dump may be deleted in the container'
foreach ($bad in @('/tmp/add-now.dump', '/tmp/attendance-devices-20261119T085013Z.dump', '/tmp/add-nightly-', '/tmp/add-nightly-x/../y', '/var/add-nightly-1.dump')) {
    Assert-True (-not (Test-BackupOwnContainerDump $bad)) "never deleted in the container: $bad"
}

# --- which old backups may go -----------------------------------------------------------
$now = New-Utc 22 1
$nights = @(12..21 | ForEach-Object { Get-BackupFileName (New-BackupStamp (New-Utc $_ 20)) })
$newest = $nights[9]
Assert-List $nights[0..2] @(Select-BackupFilesToDelete $nights 7 $newest $now) 'ten backups, keep seven: the three oldest go, oldest first'
$shuffled = @($nights[4], $nights[9], $nights[0], $nights[7], $nights[2], $nights[8], $nights[1], $nights[6], $nights[3], $nights[5])
Assert-List $nights[0..2] @(Select-BackupFilesToDelete $shuffled 7 $newest $now) 'the order in the folder does not matter'
Assert-List $nights[0..2] @(Select-BackupFilesToDelete ($foreign + $nights) 7 $newest $now) 'foreign files are neither counted nor chosen'
Assert-List @() @(Select-BackupFilesToDelete $nights[3..9] 7 $newest $now) 'exactly seven backups: nothing goes'
Assert-List @() @(Select-BackupFilesToDelete $nights[8..9] 7 $newest $now) 'two backups: nothing goes'
Assert-List $nights[0..6] @(Select-BackupFilesToDelete $nights 0 $newest $now) 'a wrong setting still leaves three backups'
Assert-List @() @(Select-BackupFilesToDelete $nights[7..9] 1 $newest $now) 'three backups never become fewer'
Assert-List @() @(Select-BackupFilesToDelete $nights 7 'add-20261221T999999Z.dump' $now) 'nothing goes when the proven backup is not in the folder'
Assert-List @() @(Select-BackupFilesToDelete $nights 7 '' $now) 'nothing goes without a proven backup'
Assert-List @() @(Select-BackupFilesToDelete @() 7 $newest $now) 'an empty folder is fine'
Assert-List @() @(Select-BackupFilesToDelete $null 7 $newest $now) 'no list at all is fine'
$future = @(25..31 | ForEach-Object { Get-BackupFileName (New-BackupStamp (New-Utc $_ 20)) })
Assert-List $nights[0..2] @(Select-BackupFilesToDelete ($nights + $future) 7 $newest $now) 'names from the future do not push out real backups and stay'
Assert-List @() @(Select-BackupFilesToDelete $nights 7 $nights[0] (New-Utc 12 21)) 'a clock that jumped back deletes nothing, least of all the new backup'
$late = Get-BackupFileName '20301221T200000Z'
Assert-List $nights[0..3] @(Select-BackupFilesToDelete ($nights + $late) 7 $late (New-Object DateTime(2030, 12, 21, 21, 0, 0, ([DateTimeKind]::Utc)))) 'a clock that jumped ahead still only removes by count'
$close = @(1..4 | ForEach-Object { Get-BackupFileName (New-BackupStamp $now.AddMinutes($_)) })
Assert-True (@(Select-BackupFilesToDelete ($close + $newest) 3 $newest $now) -cnotcontains $newest) 'the proven backup stays even when others look newer'

$oldTime = $now.AddHours(-25)
$files = @(
    [pscustomobject]@{ Name = 'add-20261220T203005Z.dump.partial'; LastWriteTimeUtc = $oldTime }
    [pscustomobject]@{ Name = 'add-20261221T203005Z.dump.partial'; LastWriteTimeUtc = $now.AddHours(-23) }
    [pscustomobject]@{ Name = 'add-20261220T203005Z.dump'; LastWriteTimeUtc = $oldTime }
    [pscustomobject]@{ Name = 'other-20261220T203005Z.dump.partial'; LastWriteTimeUtc = $oldTime }
    [pscustomobject]@{ Name = 'add-20261223T203005Z.dump.partial'; LastWriteTimeUtc = $now.AddHours(40) }
)
Assert-List @('add-20261220T203005Z.dump.partial') @(Select-BackupStalePartials $files $now) 'only our own unfinished files older than a day go'
Assert-List @() @(Select-BackupStalePartials @() $now) 'no unfinished files is fine'
$proofs = @('add-restore-proof-20261221T185900Z', 'add-restore-proof-20261221T190100Z', 'attendance-device-dashboard-postgres-1', 'add-restore-proof-x', 'my-add-restore-proof-20261201T000000Z', '')
Assert-List @('add-restore-proof-20261221T185900Z') @(Select-BackupStaleProofs $proofs $now) 'only our own test containers older than six hours go'

# --- facts about the database -----------------------------------------------------------
$answer = "revision|20261211_0066_auto_release_retry`nevents|1267483|1267613`nconnectors|93`ntables|102`n"
$facts = ConvertFrom-BackupFactsOutput $answer
Assert-Same 'version 20261211_0066_auto_release_retry, 1267483 attendance records, highest id 1267613, 93 devices, 102 tables' (Format-BackupFacts $facts) 'the answer of psql is understood'
Assert-Same (Format-BackupFacts $facts) (Format-BackupFacts (ConvertFrom-BackupFactsOutput $answer.Replace("`n", "`r`n"))) 'Windows line ends are fine'
Assert-Fails { ConvertFrom-BackupFactsOutput '' } 'incomplete' 'an empty answer is refused'
Assert-Fails { ConvertFrom-BackupFactsOutput $answer.Replace('tables|102', '') } 'tables is missing' 'a missing count is refused'
Assert-Fails { ConvertFrom-BackupFactsOutput $answer.Replace('|1267613', '|') } 'events is missing' 'a half count is refused'
$json = '{"revision":"20261211_0066_auto_release_retry","events":1267483,"maxEventId":1267613,"connectors":93,"tables":102}'
Assert-Same (Format-BackupFacts $facts) (Format-BackupFacts (ConvertFrom-BackupFactsJson $json)) 'facts from the command line'
Assert-Same (Format-BackupFacts $facts) (Format-BackupFacts (ConvertFrom-BackupFactsJson $json.Replace('"', ''))) 'facts from the command line after Windows dropped the quotes'
Assert-Fails { ConvertFrom-BackupFactsJson '{"revision":"x","events":1}' } 'maxEventId is missing' 'incomplete facts from the command line are refused'
Assert-Fails { ConvertFrom-BackupFactsJson '{"revision":"x","events":-1,"maxEventId":1,"connectors":1,"tables":1}' } 'events is missing' 'a negative count is refused'
Assert-Fails { ConvertFrom-BackupFactsJson 'hello' } 'revision is missing' 'text that is no list of facts is refused'
Assert-True ((Get-BackupFactsSql) -cmatch 'READ ONLY' -and (Get-BackupFactsSql) -notmatch '\b(insert|update|delete|drop|alter|truncate|create|lock)\b') 'the questions to the live database only read'

function New-Facts([string]$Revision = 'r1', [long]$Events = 100, [long]$MaxEventId = 120, [long]$Connectors = 9, [long]$Tables = 50) {
    return New-BackupFacts $Revision $Events $MaxEventId $Connectors $Tables
}
Assert-List @() @(Compare-BackupFacts (New-Facts) (New-Facts)) 'the same facts are complete'
Assert-List @() @(Compare-BackupFacts (New-Facts) (New-Facts -Events 105 -MaxEventId 125 -Connectors 10)) 'more records than counted before are fine'
Assert-List @('99 attendance records, expected at least 100') @(Compare-BackupFacts (New-Facts) (New-Facts -Events 99)) 'one missing record is found'
Assert-Same 1 @(Compare-BackupFacts (New-Facts) (New-Facts -MaxEventId 119)).Count 'a lower highest id is found'
Assert-Same 1 @(Compare-BackupFacts (New-Facts) (New-Facts -Connectors 8)).Count 'a missing device is found'
Assert-Same 1 @(Compare-BackupFacts (New-Facts) (New-Facts -Tables 49)).Count 'a missing table is found'
Assert-Same 1 @(Compare-BackupFacts (New-Facts) (New-Facts -Tables 51)).Count 'an extra table is found'
Assert-Same 1 @(Compare-BackupFacts (New-Facts) (New-Facts -Revision 'R1')).Count 'another database version is found'

# --- size -------------------------------------------------------------------------------
Assert-True (Test-BackupSize 6GB 6GB) 'the same size is fine'
Assert-True (Test-BackupSize 3GB 6GB) 'exactly half is still fine'
Assert-True (-not (Test-BackupSize (3GB - 1) 6GB)) 'less than half is not'
Assert-True (Test-BackupSize 6GB $null) 'the first backup has nothing to compare with'
Assert-True (Test-BackupSize 6GB 'broken') 'a broken old size is ignored'
Assert-True (-not (Test-BackupSize 2GB '6442450944')) 'an old size that is text still counts'
Assert-True (-not (Test-BackupSize 1000 $null)) 'an almost empty file is never a backup'
Assert-True (-not (Test-BackupSize 0 0)) 'an empty file is never a backup'

# --- status file ------------------------------------------------------------------------
$work = Join-Path ([IO.Path]::GetTempPath()) ('add-backup-test-' + [Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($work)
$statusFile = Join-Path $work 'backup-status.json'
function Save-Status($Status) { Write-BackupTextFile $statusFile ($Status | ConvertTo-Json -Depth 5); return (Read-BackupJsonFile $statusFile).Data }
function Get-Moment([int]$Day, [int]$Hour) { return New-Object DateTimeOffset(2026, 12, $Day, $Hour, 30, 0, ([TimeSpan]::FromHours(5))) }
# PowerShell 7 reads such text as a time, so times are compared as moments.
function Assert-Moment($Expected, $Actual, [string]$What) {
    $text = ConvertTo-BackupIsoText $Actual
    if ($null -eq $text) { Assert-True $false "$What (nothing there)"; return }
    $moment = [DateTimeOffset]::Parse($text, [Globalization.CultureInfo]::InvariantCulture)
    Assert-Same $Expected.UtcDateTime.Ticks $moment.UtcDateTime.Ticks $What
}
try {
    Assert-Same '2026-12-22T01:30:00+05:00' (ConvertTo-BackupIsoText (Get-Moment 22 1)) 'times are written with their offset'
    Assert-Same 'Missing' (Read-BackupJsonFile $statusFile).State 'a missing file is told apart'
    foreach ($bad in @('', '{', '[1,2]', 'null', '"text"')) {
        [IO.File]::WriteAllText($statusFile, $bad)
        $read = Read-BackupJsonFile $statusFile
        Assert-True ($read.State -eq 'Broken' -and $null -eq $read.Data) "broken content is told apart: '$bad'"
    }

    $status = Save-Status (New-BackupStartStatus $null (Get-Moment 21 1))
    Assert-True ($status.running -eq $true -and $null -eq $status.lastSuccess -and $null -eq $status.lastError) 'the very first start knows nothing yet'
    $wanted = @('lastAttempt', 'lastSuccess', 'lastRestoreProof', 'lastOffsite', 'lastError', 'file', 'bytes', 'sha256', 'seconds', 'running')
    Assert-List $wanted @($status.PSObject.Properties | ForEach-Object { $_.Name }) 'the status file has exactly the agreed fields'

    $good = @{
        BackupOk = $true; FinishedAt = (Get-Moment 21 2); ProofAt = (Get-Moment 21 2); OffsiteAt = (Get-Moment 21 2); Error = ''
        File = 'C:\x\add-1.dump'; Bytes = [long]5905580032; Sha256 = ('a' * 64); Seconds = [ordered]@{ dump = 360.5; total = 1200.1 }
    }
    $status = Save-Status (New-BackupEndStatus $status (Get-Moment 21 1) $good)
    Assert-Moment (Get-Moment 21 1) $status.lastAttempt 'success: last attempt is the start'
    Assert-Moment (Get-Moment 21 2) $status.lastSuccess 'success: last success is the end'
    Assert-Moment (Get-Moment 21 2) $status.lastRestoreProof 'success: the restore proof is noted'
    Assert-Moment (Get-Moment 21 2) $status.lastOffsite 'success: the second copy is noted'
    Assert-True ($status.running -eq $false -and $null -eq $status.lastError) 'success: not running, no error'
    Assert-True ($status.bytes -eq 5905580032 -and $status.file -ceq 'C:\x\add-1.dump' -and $status.sha256.Length -eq 64) 'success: file, size and SHA-256 are noted'
    Assert-Same '360.5' (Format-BackupNumber $status.seconds.dump) 'success: the time of each step is noted'

    $status = Save-Status (New-BackupStartStatus $status (Get-Moment 22 1))
    Assert-True ($status.running -eq $true -and $status.file -ceq 'C:\x\add-1.dump') 'while the next one runs the last good backup stays listed'
    Assert-Moment (Get-Moment 21 2) $status.lastSuccess 'while the next one runs the last success stays'

    $bad = @{ BackupOk = $false; FinishedAt = (Get-Moment 22 2); Error = 'The restore test failed.'; File = 'C:\x\add-2.dump'; Bytes = 1; Sha256 = 'b'; Seconds = [ordered]@{ dump = 1.0 } }
    $status = Save-Status (New-BackupEndStatus $status (Get-Moment 22 1) $bad)
    Assert-Moment (Get-Moment 22 1) $status.lastAttempt 'failure: the attempt is noted'
    Assert-Moment (Get-Moment 21 2) $status.lastSuccess 'failure: the last success stays from before'
    Assert-Moment (Get-Moment 21 2) $status.lastRestoreProof 'failure: the last proof stays from before'
    Assert-True ($status.lastError -ceq 'The restore test failed.' -and $status.running -eq $false) 'failure: the reason is noted'
    Assert-True ($status.file -ceq 'C:\x\add-1.dump' -and $status.bytes -eq 5905580032) 'failure: the last good file stays listed'

    $half = $good.Clone()
    $half.FinishedAt = Get-Moment 23 2; $half.ProofAt = Get-Moment 23 2; $half.OffsiteAt = $null
    $half.Error = 'The backup on this server is good, but the second copy failed.'; $half.File = 'C:\x\add-3.dump'
    $status = Save-Status (New-BackupEndStatus $status (Get-Moment 23 1) $half)
    Assert-Moment (Get-Moment 23 2) $status.lastSuccess 'second copy failed: the local backup still counts'
    Assert-Moment (Get-Moment 21 2) $status.lastOffsite 'second copy failed: the older second copy stays noted'
    Assert-True ($status.lastError -match 'second copy failed' -and $status.file -ceq 'C:\x\add-3.dump') 'second copy failed: the problem is noted'
    Assert-Same 1 @([IO.Directory]::GetFiles($work)).Count 'no temporary files are left behind'

    # --- copying and hashing -------------------------------------------------------------
    $from = Join-Path $work 'from.bin'
    $to = Join-Path $work 'to.bin'
    $bytes = New-Object byte[] 9000011
    (New-Object Random(7)).NextBytes($bytes)
    [IO.File]::WriteAllBytes($from, $bytes)
    $wantedHash = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($bytes)).Replace('-', '').ToLowerInvariant()
    Copy-BackupFile $from $to 60
    Assert-Same $wantedHash (Get-BackupFileHash $to 60) 'a copied file has the same SHA-256'
    Assert-Same $wantedHash (Get-BackupFileHash $to 60 -FromDisk) 'the same SHA-256 when it is read from the disk'
    [IO.File]::WriteAllText($to, '')
    Assert-Same 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' (Get-BackupFileHash $to 60) 'SHA-256 of an empty file'
    Assert-Fails { Copy-BackupFile $from $to 0 } 'stopped after' 'a copy stops at its time limit'
    Assert-Fails { Get-BackupFileHash $from 0 -FromDisk } 'stopped after' 'reading stops at its time limit'

    # --- running programs ----------------------------------------------------------------
    if ($onWindows) {
        $shell = Join-Path $env:SystemRoot 'System32\cmd.exe'
        $exitThree = @('/d', '/c', 'echo out& echo bad 1>&2& exit 3')
        $many = @('/d', '/c', 'for /L %i in (1,1,20000) do @echo line %i')
        $echoInput = @('/d', '/c', 'findstr hello')
        $sleeper = Join-Path $env:SystemRoot 'System32\ping.exe'
        $slow = @('-n', '30', '127.0.0.1')
    }
    else {
        $shell = '/bin/sh'
        $exitThree = @('-c', 'echo out; echo bad >&2; exit 3')
        $many = @('-c', 'i=0; while [ $i -lt 20000 ]; do i=$((i+1)); echo line $i; done')
        $echoInput = @('-c', 'grep hello')
        $sleeper = '/bin/sleep'
        $slow = @('30')
    }
    $result = Invoke-BackupProcess $shell $exitThree 60
    Assert-True ($result.ExitCode -eq 3 -and -not $result.TimedOut) 'the exit code comes back'
    Assert-Same 'out' $result.Output.Trim() 'the output comes back'
    Assert-True ($result.ErrorLineCount -eq 1 -and $result.FirstErrorLine -ceq 'bad') 'error lines are counted'
    $result = Invoke-BackupProcess $shell $many 120
    Assert-Same 20000 @($result.Output.Trim() -split '\r?\n').Count 'a lot of output does not block the program'
    $result = Invoke-BackupProcess $shell $echoInput 60 "hello world`n"
    Assert-True ($result.Output -match 'hello world') 'text reaches the program'
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $result = Invoke-BackupProcess $sleeper $slow 2
    Assert-True ($result.TimedOut -and $result.ExitCode -ne 0 -and $clock.Elapsed.TotalSeconds -lt 20) 'a program that takes too long is stopped'
}
finally { [IO.Directory]::Delete($work, $true) }

# --- settings ---------------------------------------------------------------------------
$settings = Get-BackupSettings $null 'C:\Guard'
Assert-Same 'C:\ProgramData\StateLife\AttendanceDeviceDashboard\backups\nightly' $settings.LocalDir 'no settings: standard folder'
Assert-Same 'C:\Program Files\Docker\Docker\resources\bin\docker.exe' $settings.DockerExe 'no settings: standard Docker program'
Assert-Same 'attendance-device-dashboard' $settings.ComposeProject 'no settings: standard ADD project'
Assert-True ($settings.KeepLocal -eq 7 -and $settings.KeepOffsite -eq 14 -and $settings.OffsiteDir -ceq '') 'no settings: standard numbers and no second copy'
Assert-Same 'C:\Guard\config\offsite.cred' $settings.OffsiteLoginFile 'no settings: standard login file'
$own = '{"composeProject":"add-test","dockerExe":"D:\\d\\docker.exe","backup":{"localDir":"D:\\b\\","keepLocal":9,"keepOffsite":30,"offsiteDir":"\\\\10.10.50.3\\ADD\\","offsiteCredentialFile":"D:\\c.cred"}}' | ConvertFrom-Json
$settings = Get-BackupSettings $own 'C:\Guard'
Assert-List @('D:\d\docker.exe', 'add-test', 'D:\b', '9', '30', '\\10.10.50.3\ADD', 'D:\c.cred') @($settings.PSObject.Properties | ForEach-Object { [string]$_.Value }) 'own settings are used'
$wrong = '{"composeProject":"x --all","dockerExe":"calc","backup":{"localDir":"relative","keepLocal":0,"keepOffsite":"many"}}' | ConvertFrom-Json
$settings = Get-BackupSettings $wrong 'C:\Guard'
Assert-True ($settings.KeepLocal -eq 7 -and $settings.KeepOffsite -eq 14 -and $settings.ComposeProject -ceq 'attendance-device-dashboard' -and $settings.LocalDir -match 'nightly' -and $settings.DockerExe -match 'docker\.exe') 'wrong settings fall back to the standard'

$config = '{"relayUrl":"https://example.invalid/exec?a=1&b=2","dialysis":{"heartbeatFiles":["a","b"]},"backup":{"keepLocal":9,"offsiteDir":""}}' | ConvertFrom-Json
$config = (Set-BackupOffsiteInConfig $config '\\10.10.50.3\ADD' 'C:\Guard\config\offsite.cred') | ConvertTo-Json -Depth 10 | ConvertFrom-Json
Assert-True ($config.backup.offsiteDir -ceq '\\10.10.50.3\ADD' -and $config.backup.offsiteCredentialFile -ceq 'C:\Guard\config\offsite.cred') 'the second copy is switched on in the settings'
Assert-True ($config.relayUrl -ceq 'https://example.invalid/exec?a=1&b=2' -and $config.backup.keepLocal -eq 9 -and @($config.dialysis.heartbeatFiles).Count -eq 2) 'all other settings stay'
$config = Set-BackupOffsiteInConfig $null '\\s\x' 'C:\y'
Assert-Same '\\s\x' $config.backup.offsiteDir 'it also works without earlier settings'

Assert-Same '\\10.10.50.3\ADD-Backups' (Get-BackupShareRoot '\\10.10.50.3\ADD-Backups') 'a shared folder'
Assert-Same '\\10.10.50.3\D$' (Get-BackupShareRoot '\\10.10.50.3\D$\StateLife\ADD backups') 'the share of a deeper folder'
foreach ($bad in @('', 'C:\backups', '\\10.10.50.3', '\\10.10.50.3\', '\\.\pipe\docker', '\\?\C:\x', '\\s\x\..\y', '//10.10.50.3/ADD')) {
    Assert-True ($null -eq (Get-BackupShareRoot $bad)) "not a shared folder: '$bad'"
}

# --- command lines and other small decisions --------------------------------------------
Assert-Same 'plain' (ConvertTo-BackupNativeArgument 'plain') 'a simple argument stays as it is'
Assert-Same '""' (ConvertTo-BackupNativeArgument '') 'an empty argument is not lost'
Assert-Same '"a b"' (ConvertTo-BackupNativeArgument 'a b') 'spaces are quoted'
Assert-Same '"say \"hi\""' (ConvertTo-BackupNativeArgument 'say "hi"') 'quotes are escaped'
Assert-Same '"C:\a b\\"' (ConvertTo-BackupNativeArgument 'C:\a b\') 'a last backslash does not eat the quote'
Assert-Same '"x\\\"y"' (ConvertTo-BackupNativeArgument 'x\"y') 'a backslash before a quote is escaped'
Assert-Same 'exec c sh -c "echo $HOME"' (Join-BackupNativeArguments @('exec', 'c', 'sh', '-c', 'echo $HOME')) 'a whole command line'
$dump = Get-BackupDumpCommand '/tmp/add-nightly-1.dump' 3000
Assert-True ($dump.Contains('umask 077;') -and $dump.Contains('pg_dump -Fc --compress=zstd:3') -and $dump.Contains('timeout 3000') -and $dump.EndsWith(' -f /tmp/add-nightly-1.dump') -and -not $dump.Contains('"')) 'the dump command'
$proof = (Get-BackupProofArguments 'add-restore-proof-1' ('sha256:' + 'c' * 64)) -join ' '
foreach ($part in @('--name add-restore-proof-1', '--label statelife.guard=restore-proof', '--network none', '--memory 12g', '--cpus 8', '--shm-size 2g', '--pull never', '-c fsync=off', '-c wal_level=minimal', '-c max_wal_senders=0', '-c autovacuum=off')) {
    Assert-True $proof.Contains($part) "the test database runs with $part"
}
Assert-True ($proof -notmatch '--volume|-v |--mount|--publish|--restart|--privileged') 'the test database shares nothing with the live one'
$df = "Filesystem           1024-blocks    Used Available Capacity Mounted on`n/dev/sde             1055762868 173512345 828546789  17% /var/lib/postgresql/data`n"
Assert-Same ([long]828546789 * 1024) (Get-BackupDfAvailableBytes $df) 'free space inside Docker'
Assert-Fails { Get-BackupDfAvailableBytes 'df: no such file' } 'could not be read' 'an unreadable free space is refused'
Assert-True (Test-BackupDeployRunning @('C:\actions-runner\bin\Runner.Worker.exe')) 'an ADD update is seen'
Assert-True (Test-BackupDeployRunning @('C:\actions-runner-fwa-viewer\bin\Runner.Worker.exe', 'c:\Actions-Runner\bin.2.330.0\Runner.Worker.exe')) 'an ADD update is seen next to another job'
Assert-True (-not (Test-BackupDeployRunning @('C:\actions-runner-fwa-viewer\bin\Runner.Worker.exe'))) 'a job of the other runner does not count'
Assert-True (Test-BackupDeployRunning @('')) 'a job without a known path may be an ADD update'
Assert-True (-not (Test-BackupDeployRunning @())) 'no job, no ADD update'
Assert-Same '2026-12-22T01:30:00+05:00 OK     two lines' (Format-BackupLogLine (Get-Moment 22 1) 'OK' "two`r`nlines") 'a log entry is always one line'
Assert-Same '5.50 GB' (Format-BackupSize 5905580032) 'sizes are easy to read'

# --- the stored login -------------------------------------------------------------------
if ($onWindows) {
    $password = New-Object Security.SecureString
    foreach ($character in 'Test only: "quotes", \slash\ and #1'.ToCharArray()) { $password.AppendChar($character) }
    $text = Protect-BackupLogin (New-Object System.Management.Automation.PSCredential('10.10.50.3\backup-test', $password))
    Assert-True ($text -notmatch 'quotes' -and $text -notmatch 'slash') 'the stored password is not readable'
    $login = Unprotect-BackupLogin $text
    Assert-Same '10.10.50.3\backup-test' $login.UserName 'the user name comes back'
    Assert-Same 'Test only: "quotes", \slash\ and #1' (New-Object Net.NetworkCredential('', $login.Password)).Password 'the password comes back'
    Assert-True ($text -cne (Protect-BackupLogin $login)) 'each stored login is sealed differently'
    $changed = $text | ConvertFrom-Json
    $changed.entropy = [Convert]::ToBase64String((New-Object byte[] 32))
    Assert-Fails { Unprotect-BackupLogin ($changed | ConvertTo-Json) } '.' 'a changed login file cannot be opened'
    # The login that the owner stored on the ADD server on 22 December 2026 was written like
    # this. It must keep working, so that nobody has to type the password again.
    $entropy = [byte[]](1..32)
    $sealed = [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::Unicode.GetBytes('First one #2'), $entropy, 'LocalMachine')
    $stored = @{ v = 1; user = 'first-user'; entropy = [Convert]::ToBase64String($entropy); secret = [Convert]::ToBase64String($sealed) } | ConvertTo-Json
    $login = Unprotect-BackupLogin $stored
    Assert-Same 'first-user' $login.UserName 'the user name of the first stored login comes back'
    Assert-Same 'First one #2' (New-Object Net.NetworkCredential('', $login.Password)).Password 'the password of the first stored login comes back'
}
else { Write-Host 'skipped the stored login: it needs Windows' }

# --- the scripts themselves -------------------------------------------------------------
# The words are put together here, so that this file passes its own scan.
$forbidden = [ordered]@{
    'stopping all Linux systems'  = 'w' + 'sl(\.exe)?\W+--shut' + 'down'
    'removing a Linux system'     = '--unreg' + 'ister'
    'cleaning up all of Docker'   = '\bpru' + 'ne\b'
    'taking ADD down'             = 'compose\W+do' + 'wn'
    'dropping a database'         = 'drop' + 'db|drop\s+data' + 'base'
    'removing a Docker volume'    = 'volume\W+r' + 'm\b'
    'restarting Windows'          = 'Restart' + '-Computer|Stop' + '-Computer|shut' + 'down\.exe'
    'touching a running container' = '(?-i)''(comp' + 'ose|rest' + 'art|st' + 'op|ki' + 'll|pau' + 'se|upd' + 'ate)'''
}
$scripts = @('backup-core.ps1', 'backup.ps1', 'set-offsite-login.ps1', 'tests\test-backup.ps1')
foreach ($name in $scripts) {
    $path = Join-Path $source $name.Replace('\', [string][IO.Path]::DirectorySeparatorChar)
    $text = [IO.File]::ReadAllText($path)
    foreach ($what in $forbidden.Keys) { Assert-True ($text -notmatch $forbidden[$what]) "$name has no command for $what" }
    Assert-True ($text -cnotmatch '[^\x09\x0A\x0D\x20-\x7E]') "$name is plain ASCII"
    $tokens = $null
    $problems = $null
    [void][System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$problems)
    $first = ''
    if (@($problems).Count -gt 0) { $first = 'line {0}: {1}' -f @($problems)[0].Extent.StartLineNumber, @($problems)[0].Message }
    Assert-Same '' $first "$name can be read by PowerShell $($PSVersionTable.PSVersion)"
    $newer = @($tokens | Where-Object { @('AndAnd', 'OrOr', 'QuestionMark', 'QuestionQuestion', 'QuestionQuestionEquals', 'QuestionDot', 'QuestionLBracket') -contains [string]$_.Kind })
    Assert-Same 0 $newer.Count "$name uses nothing that PowerShell 5.1 does not know"
}
$main = [IO.File]::ReadAllText((Join-Path $source 'backup.ps1'))
$proofAt = $main.IndexOf('Invoke-BackupRestoreProof -HostFile')
$secondAt = $main.IndexOf('Invoke-BackupSecondCopy $copy')
$cleanAt = $main.IndexOf('Remove-BackupOldFiles $settings.LocalDir')
Assert-True ($proofAt -gt 0 -and $secondAt -gt $proofAt -and $cleanAt -gt $secondAt) 'old backups only go after the restore test and the second copy'

Write-Host ('{0} checks passed, {1} failed' -f $counts.Passed, $counts.Failed)
if ($counts.Failed -gt 0) { exit 1 }
exit 0
