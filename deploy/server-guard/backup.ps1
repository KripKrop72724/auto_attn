<#
.SYNOPSIS
Backs up the ADD database, proves the backup by restoring it, and keeps a second copy.

.DESCRIPTION
Runs as SYSTEM every night at 01:30, or by hand from an administrator window. ADD keeps
working all the time: the live database only sees a few counts and a normal pg_dump.

1. waits for a running ADD update and until the database answers, then checks the free space
2. counts a few tables and dumps the database inside its own container
3. copies the dump to this server and compares SHA-256 and size
4. restores that copy into a throwaway database without network and compares the counts
5. copies it to the other server, reads it back and compares SHA-256
6. removes the oldest backups, but only when the new one was proven

A file named add-<time>.dump is a finished backup. Anything unfinished or not proven is
called add-<time>.dump.partial and is removed after a day, once a newer backup is proven.

Exit code 0: everything that was asked for worked, or another backup is already running.
Exit code 1: there is no good new backup.
Exit code 2: the new backup is good, but the second copy or the clean-up failed.

.PARAMETER DryRun
Checks everything that can be checked and changes nothing.

.PARAMETER SkipOffsite
Makes no copy on the other server.

.PARAMETER SkipRestoreProof
Makes no restore test. Old backups are then kept, because the new one is not proven. For the
same reason it does not count as the last good backup in the status file.

.PARAMETER ExistingContainerDump
Uses a dump that is already inside the postgres container instead of making a new one.

.PARAMETER ExpectedFactsJson
The counts taken before that dump, as text or as the full path of a file:
{"revision":"...","events":1,"maxEventId":1,"connectors":1,"tables":1}

.EXAMPLE
.\backup.ps1 -DryRun

.EXAMPLE
.\backup.ps1 -ExistingContainerDump /tmp/name.dump -ExpectedFactsJson C:\Temp\facts.json
#>
[CmdletBinding()]
param(
    [string]$Root = 'C:\ProgramData\StateLife\ServerGuard',
    [switch]$DryRun,
    [switch]$SkipOffsite,
    [switch]$SkipRestoreProof,
    [string]$ExistingContainerDump = '',
    [string]$ExpectedFactsJson = ''
)
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'backup-core.ps1')

# Hard limits in seconds. What takes longer is stopped and counts as failed. The scheduled task
# ends everything after 8 hours, which is about what all limits together add up to.
$limits = @{
    Short      = 60
    Ready      = 900
    Start      = 300
    Query      = 360
    Dump       = 2700
    Copy       = 1200
    Hash       = 900
    Restore    = 5400
    Offsite    = 1800
    DeployWait = 7200
}
# Docker keeps its own disk in a file on the same drive as the backups. The restore test can make
# that file grow by the whole database (43 GB) and three dumps, and it never shrinks by itself.
$neededLocalBytes = 100GB
$neededDockerBytes = 100GB
$proofDatabase = 'add_restore_proof'

$configFile = Join-Path $Root 'config\guard.json'
$statusFile = Join-Path $Root 'state\backup-status.json'
$logFile = Join-Path $Root 'logs\backup.log'

# What this run has reached so far. The functions below fill it in.
$run = @{
    Step      = ''
    Clock     = $null
    Seconds   = [ordered]@{}
    BackupOk  = $false
    File      = $null
    Bytes     = $null
    Sha256    = $null
    ProofAt   = $null
    OffsiteAt = $null
    Problems  = @()
}

function Write-BackupLog([string]$Level, [string]$Message) {
    $line = Format-BackupLogLine ([DateTimeOffset]::Now) $Level $Message
    Write-Host $line
    try {
        $older = $logFile + '.1'
        if ([IO.File]::Exists($logFile) -and (New-Object IO.FileInfo($logFile)).Length -gt 5MB) {
            if ([IO.File]::Exists($older)) { [IO.File]::Delete($older) }
            [IO.File]::Move($logFile, $older)
        }
        [IO.File]::AppendAllText($logFile, $line + "`r`n")
    }
    catch { Write-Host 'The log file could not be written.' }
}

function Start-BackupStep([string]$Name) {
    $run.Step = $Name
    $run.Clock = [Diagnostics.Stopwatch]::StartNew()
}

# Ends the current step with one line in the log and keeps its time for the status file.
function Stop-BackupStep([string]$Level, [string]$Message) {
    $seconds = [Math]::Round($run.Clock.Elapsed.TotalSeconds, 1)
    $run.Seconds[$run.Step] = $seconds
    Write-BackupLog $Level ('{0}: {1} ({2} s)' -f $run.Step, $Message, (Format-BackupNumber $seconds))
    $run.Step = ''
}

# For a step that fails after the backup itself is good.
function Add-BackupProblem([string]$Message) {
    if ($run.Step.Length -gt 0) { Stop-BackupStep 'FAILED' $Message } else { Write-BackupLog 'FAILED' $Message }
    $run.Problems += $Message
}

function Save-BackupStatus($Status) {
    Write-BackupTextFile -Path $statusFile -Text (($Status | ConvertTo-Json -Depth 5) + "`r`n")
}

# SYSTEM runs the nightly backup and an administrator the manual one, so both must be able
# to open the same lock. Returns nothing when another backup holds it.
function Enter-BackupLock {
    $security = New-Object Security.AccessControl.MutexSecurity
    foreach ($sid in @('S-1-5-18', 'S-1-5-32-544')) {
        $who = New-Object Security.Principal.SecurityIdentifier($sid)
        $rule = New-Object Security.AccessControl.MutexAccessRule($who, [Security.AccessControl.MutexRights]::FullControl, [Security.AccessControl.AccessControlType]::Allow)
        $security.AddAccessRule($rule)
    }
    $createdNew = $false
    $mutex = New-Object Threading.Mutex($false, 'Global\StateLifeServerGuardBackup', [ref]$createdNew, $security)
    $owned = $false
    try { $owned = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $owned = $true }
    if ($owned) { return $mutex }
    $mutex.Dispose()
    return $null
}

function Read-BackupExpectedFacts([string]$Text) {
    $Text = $Text.Trim()
    if (-not $Text.StartsWith('{')) { $Text = [IO.File]::ReadAllText($Text) }
    return (ConvertFrom-BackupFactsJson $Text)
}

# Runs docker.exe with a hard time limit. The log gets the exit code and the first error
# line. With -HideErrorText it only gets the number of error lines: that is for commands
# whose error text could hold rows of the database.
function Invoke-BackupDocker([string[]]$Arguments, [int]$TimeoutSeconds, [string]$FailureText, [string]$InputText = '', [switch]$HideErrorText, [switch]$AllowFailure) {
    $result = $null
    try {
        $result = Invoke-BackupProcess -FilePath $settings.DockerExe -Arguments $Arguments -TimeoutSeconds $TimeoutSeconds -InputText $InputText
    }
    catch {
        Write-BackupLog 'DETAIL' ('docker {0}: {1}' -f $Arguments[0], (Get-BackupErrorText $_))
        throw ('{0} (the Docker program did not start).' -f $FailureText)
    }
    if ($AllowFailure -or ($result.ExitCode -eq 0 -and -not $result.TimedOut)) { return $result }
    $reason = 'exit code {0}, {1} error lines' -f $result.ExitCode, $result.ErrorLineCount
    if ($result.TimedOut) { $reason = 'stopped after {0} minutes' -f (Format-BackupNumber ($TimeoutSeconds / 60) '0.#') }
    $detail = ''
    if (-not $HideErrorText -and $result.FirstErrorLine.Length -gt 0) { $detail = ': ' + $result.FirstErrorLine }
    Write-BackupLog 'DETAIL' ('docker {0}: {1}{2}' -f $Arguments[0], $reason, $detail)
    throw ('{0} ({1}).' -f $FailureText, $reason)
}

# The program path of every running GitHub runner job; empty text when Windows hides it.
function Get-BackupWorkerPaths {
    foreach ($worker in @(Get-Process -Name 'Runner.Worker' -ErrorAction SilentlyContinue)) {
        $path = ''
        try { $path = [string]$worker.Path } catch { $path = '' }
        if ($path.Length -eq 0) {
            try {
                $detail = Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId = {0}' -f $worker.Id) -OperationTimeoutSec 30
                if ($null -ne $detail) { $path = [string]$detail.ExecutablePath }
            }
            catch { $path = '' }
        }
        $path
    }
}

function Wait-BackupDeployEnd {
    if (-not (Test-BackupDeployRunning @(Get-BackupWorkerPaths))) { return }
    if ($DryRun) {
        Write-BackupLog 'INFO' 'an ADD update is running now; a real backup would wait for it'
        return
    }
    Start-BackupStep 'waiting'
    Write-BackupLog 'INFO' 'waiting: an ADD update is running; the backup starts when it is finished'
    while (Test-BackupDeployRunning @(Get-BackupWorkerPaths)) {
        if ($run.Clock.Elapsed.TotalSeconds -ge $limits.DeployWait) { throw 'An ADD update was still running after 2 hours, so no backup was taken.' }
        Start-Sleep -Seconds 60
    }
    Stop-BackupStep 'OK' 'the ADD update is finished'
}

# After a crash the guard starts Docker again, and the ADD database opens some time after that.
# So a real run keeps asking for a while. Gives the database container and the Docker version.
function Wait-BackupLiveDatabase {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while ($true) {
        try {
            $answer = Invoke-BackupDocker -Arguments @('version', '--format', '{{.Server.Version}}') -TimeoutSeconds $limits.Short -FailureText 'Docker did not answer, so no backup was taken'
            $live = Get-BackupLiveContainer
            [void](Invoke-BackupDocker -TimeoutSeconds $limits.Short -FailureText 'The ADD database did not answer, so no backup was taken' -Arguments @(
                'exec', $live.Id, 'sh', '-c', 'exec pg_isready -q -U $POSTGRES_USER -d $POSTGRES_DB'
            ))
            return [pscustomobject]@{ Id = $live.Id; ImageId = $live.ImageId; Version = $answer.Output.Trim() }
        }
        catch {
            if ($DryRun -or $clock.Elapsed.TotalSeconds -ge $limits.Ready) { throw }
            Write-BackupLog 'INFO' ('preflight: asking again in a minute: {0}' -f (Get-BackupErrorText $_))
        }
        Start-Sleep -Seconds 60
    }
}

# The running postgres container of ADD and the image it was started from.
function Get-BackupLiveContainer {
    $list = Invoke-BackupDocker -TimeoutSeconds $limits.Short -FailureText 'Docker did not list the ADD programs' -Arguments @(
        'ps', '--no-trunc', '--format', '{{.ID}}', '--filter', 'status=running',
        '--filter', ('label=com.docker.compose.project=' + $settings.ComposeProject),
        '--filter', 'label=com.docker.compose.service=postgres',
        '--filter', 'label=com.docker.compose.oneoff=False'
    )
    $ids = @($list.Output -split '\r?\n' | Where-Object { $_ -cmatch '^[0-9a-f]{64}\z' })
    if ($ids.Count -ne 1) { throw 'The ADD database is not running, so no backup was taken.' }
    $image = Invoke-BackupDocker -TimeoutSeconds $limits.Short -FailureText 'Docker did not describe the ADD database' -Arguments @(
        'inspect', '--type', 'container', '--format', '{{.Image}}', $ids[0]
    )
    $imageId = $image.Output.Trim()
    if ($imageId -cnotmatch '^sha256:[0-9a-f]{64}\z') { throw 'Docker did not describe the ADD database.' }
    return [pscustomobject]@{ Id = $ids[0]; ImageId = $imageId }
}

# Removes one of our own test containers together with its storage. Says whether it is gone.
function Remove-BackupProofContainer([string]$Name) {
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        try {
            [void](Invoke-BackupDocker -Arguments @('rm', '-f', '-v', $Name) -TimeoutSeconds $limits.Start -FailureText 'The test database could not be removed' -AllowFailure)
            $left = Invoke-BackupDocker -Arguments @('ps', '--all', '--quiet', '--filter', ('name=' + $Name)) -TimeoutSeconds $limits.Short -FailureText 'Docker did not list the test database' -AllowFailure
            if ($left.ExitCode -eq 0 -and $left.Output.Trim().Length -eq 0) { return $true }
        }
        catch { Write-BackupLog 'DETAIL' (Get-BackupErrorText $_) }
        Start-Sleep -Seconds 10
    }
    return $false
}

function Remove-BackupContainerDump([string]$Container, [string]$Path) {
    try {
        [void](Invoke-BackupDocker -Arguments @('exec', $Container, 'rm', '-f', $Path) -TimeoutSeconds $limits.Start -FailureText 'The dump inside Docker could not be removed')
    }
    catch { Write-BackupLog 'WARN' ('{0} The next backup removes it.' -f (Get-BackupErrorText $_)) }
}

# Cleans up after a run that was interrupted: only our own things, only after six hours.
function Remove-BackupLeftovers([string]$Container) {
    try {
        $list = Invoke-BackupDocker -Arguments @('ps', '--all', '--format', '{{.Names}}', '--filter', 'label=statelife.guard=restore-proof') -TimeoutSeconds $limits.Short -FailureText 'Docker did not list old test databases'
        foreach ($name in @(Select-BackupStaleProofs -Names @($list.Output -split '\r?\n') -UtcNow ([DateTime]::UtcNow))) {
            if (Remove-BackupProofContainer $name) { Write-BackupLog 'INFO' ('removed the old test database {0}' -f $name) }
        }
        # A dump that was handed to this run may be older than that and is still needed.
        if ($ExistingContainerDump.Length -eq 0) {
            $command = 'find /tmp -maxdepth 1 -type f -name ''add-nightly-*'' -mmin +360 -exec rm -f {} \;'
            [void](Invoke-BackupDocker -Arguments @('exec', $Container, 'sh', '-c', $command) -TimeoutSeconds $limits.Start -FailureText 'Old dumps inside Docker could not be removed')
        }
    }
    catch { Write-BackupLog 'WARN' (Get-BackupErrorText $_) }
}

function Invoke-BackupPreflight {
    Start-BackupStep 'preflight'
    $live = Wait-BackupLiveDatabase
    if (-not $DryRun) { Remove-BackupLeftovers $live.Id }
    $drive = New-Object IO.DriveInfo([IO.Path]::GetPathRoot($settings.LocalDir))
    $localFree = $drive.AvailableFreeSpace
    if ($localFree -lt $neededLocalBytes) {
        throw ('Drive {0} has only {1} free. The backup needs {2}.' -f $drive.Name, (Format-BackupSize $localFree), (Format-BackupSize $neededLocalBytes))
    }
    $usage = Invoke-BackupDocker -Arguments @('exec', $live.Id, 'df', '-Pk', '/var/lib/postgresql/data') -TimeoutSeconds $limits.Short -FailureText 'The free space inside Docker could not be read'
    $dockerFree = Get-BackupDfAvailableBytes $usage.Output
    if ($dockerFree -lt $neededDockerBytes) {
        throw ('Docker has only {0} free. The backup needs {1}.' -f (Format-BackupSize $dockerFree), (Format-BackupSize $neededDockerBytes))
    }
    Stop-BackupStep 'OK' ('Docker {0} and the ADD database are running, {1} free on {2}, {3} free inside Docker' -f $live.Version, (Format-BackupSize $localFree), $drive.Name, (Format-BackupSize $dockerFree))
    return $live
}

function Get-BackupFacts([string[]]$Arguments, [string]$FailureText) {
    $answer = Invoke-BackupDocker -Arguments $Arguments -TimeoutSeconds $limits.Query -FailureText $FailureText -InputText (Get-BackupFactsSql) -HideErrorText
    return (ConvertFrom-BackupFactsOutput $answer.Output)
}

# The name of a backup tells how old its data is, so a dump that was already there gets the
# time when it was written, not the time of this run.
function Get-BackupExistingStamp([string]$Container, [string]$Path) {
    $answer = Invoke-BackupDocker -Arguments @('exec', $Container, 'stat', '-c', '%Y', $Path) -TimeoutSeconds $limits.Short -FailureText ('{0} was not found inside the database container' -f $Path)
    $seconds = $answer.Output.Trim()
    if ($seconds -cnotmatch '^[0-9]{9,11}\z') { throw ('The time of {0} could not be read.' -f $Path) }
    $time = [DateTimeOffset]::FromUnixTimeSeconds([long]$seconds).UtcDateTime
    if (([DateTime]::UtcNow - $time).TotalHours -gt 24) { throw ('{0} is more than a day old, so it does not count as a new backup.' -f $Path) }
    return (New-BackupStamp $time)
}

function Get-BackupFolderFiles([string]$Folder) {
    return (New-Object IO.DirectoryInfo($Folder)).GetFiles('add-*')
}

# Size of the last good backup. Without a status file the newest backup in the folder counts.
function Get-BackupPreviousBytes {
    $known = Get-BackupValue $previousStatus 'bytes'
    if ($null -ne $known) { return $known }
    $newest = @(Get-BackupFolderFiles $settings.LocalDir | Where-Object { $null -ne (Get-BackupFileTime $_.Name) } | Sort-Object -Property Name -Descending)
    if ($newest.Count -gt 0) { return $newest[0].Length }
    return $null
}

# Dumps inside the container, copies the dump here and compares both. The file keeps the name
# of an unfinished one until it is proven.
function Save-BackupHostCopy([string]$Container) {
    $stamp = $runStamp
    $dump = Get-BackupContainerDump $runStamp
    if ($ExistingContainerDump.Length -gt 0) { $dump = $ExistingContainerDump }
    $saved = $false
    try {
        Start-BackupStep 'dump'
        if ($ExistingContainerDump.Length -gt 0) {
            $stamp = Get-BackupExistingStamp $Container $dump
            Stop-BackupStep 'OK' ('using {0}, written {1}' -f $dump, $stamp)
        }
        else {
            $command = Get-BackupDumpCommand $dump $limits.Dump
            [void](Invoke-BackupDocker -Arguments @('exec', $Container, 'sh', '-c', $command) -TimeoutSeconds ($limits.Dump + 120) -FailureText 'The database dump failed' -HideErrorText)
            Stop-BackupStep 'OK' ('the database was dumped to {0} inside Docker' -f $dump)
        }

        Start-BackupStep 'copy'
        [void][IO.Directory]::CreateDirectory($settings.LocalDir)
        $final = [IO.Path]::Combine($settings.LocalDir, (Get-BackupFileName $stamp))
        $partial = $final + '.partial'
        if ([IO.File]::Exists($final)) { throw ('{0} is already there and was not touched.' -f $final) }
        [void](Invoke-BackupDocker -Arguments @('cp', ($Container + ':' + $dump), $partial) -TimeoutSeconds $limits.Copy -FailureText 'The dump could not be copied out of Docker')
        $bytes = (New-Object IO.FileInfo($partial)).Length
        Stop-BackupStep 'OK' ('{0} copied to this server' -f (Format-BackupSize $bytes))

        Start-BackupStep 'check'
        $hashHere = Get-BackupFileHash -Path $partial -TimeoutSeconds $limits.Hash
        $answer = Invoke-BackupDocker -Arguments @('exec', $Container, 'timeout', [string]$limits.Hash, 'sha256sum', $dump) -TimeoutSeconds ($limits.Hash + 60) -FailureText 'The dump inside Docker could not be read again'
        $hashInside = ''
        if ($answer.Output -cmatch '^([0-9a-f]{64})\s') { $hashInside = $Matches[1] }
        if ($hashInside -cne $hashHere) { throw 'The copy on this server differs from the dump inside Docker.' }
        $previousBytes = Get-BackupPreviousBytes
        if (-not (Test-BackupSize $bytes $previousBytes)) {
            $before = 'there is no earlier one'
            if ($null -ne $previousBytes) { $before = 'the last good one had ' + (Format-BackupSize ([long]$previousBytes)) }
            throw ('The new backup is much too small: {0}, {1}.' -f (Format-BackupSize $bytes), $before)
        }
        $saved = $true
        Stop-BackupStep 'OK' ('{0} is the same here and inside Docker, SHA-256 {1}' -f [IO.Path]::GetFileName($final), $hashHere)
        return [pscustomobject]@{ Partial = $partial; Path = $final; Bytes = $bytes; Sha256 = $hashHere }
    }
    finally {
        # A dump that was handed to this run is only removed when it is safe here, and only
        # when its name is one of ours.
        if ((Test-BackupOwnContainerDump $dump) -and ($saved -or $ExistingContainerDump.Length -eq 0)) {
            Remove-BackupContainerDump $Container $dump
        }
    }
}

# While the image prepares its storage it runs a temporary server that only listens on a
# local socket. An answer over 127.0.0.1 therefore means that the final server is up.
function Wait-BackupProofReady([string]$Name) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while ($true) {
        $answer = Invoke-BackupDocker -TimeoutSeconds 30 -FailureText 'The test database did not answer' -AllowFailure -Arguments @(
            'exec', $Name, 'psql', '-X', '-q', '-A', '-t', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres', '-c', 'SELECT 1'
        )
        if ($answer.ExitCode -eq 0 -and $answer.Output.Trim() -eq '1') { return }
        if ($answer.FirstErrorLine -match 'is not running') { throw 'The test database stopped by itself.' }
        if ($clock.Elapsed.TotalSeconds -ge $limits.Start) { throw 'The test database did not start within 5 minutes.' }
        Start-Sleep -Seconds 3
    }
}

# Restores the file that we keep into a throwaway database server and compares the counts.
# The live database is not involved; only the image is the same.
function Invoke-BackupRestoreProof([string]$HostFile, [string]$ImageId, $ExpectedFacts) {
    $name = Get-BackupProofName $runStamp
    try {
        [void](Invoke-BackupDocker -Arguments (Get-BackupProofArguments $name $ImageId) -TimeoutSeconds $limits.Start -FailureText 'The test database could not be started')
        Wait-BackupProofReady $name
        [void](Invoke-BackupDocker -Arguments @('cp', $HostFile, ($name + ':/tmp/add-proof.dump')) -TimeoutSeconds $limits.Copy -FailureText 'The backup could not be copied into the test database')
        [void](Invoke-BackupDocker -Arguments @('exec', $name, 'createdb', '-U', 'postgres', '-T', 'template0', $proofDatabase) -TimeoutSeconds $limits.Start -FailureText 'The test database could not be prepared' -HideErrorText)
        Write-BackupLog 'INFO' ('proof: restoring the backup in {0}' -f $name)
        [void](Invoke-BackupDocker -TimeoutSeconds $limits.Restore -FailureText 'The restore test of the new backup failed' -HideErrorText -Arguments @(
            'exec', $name, 'pg_restore', '-U', 'postgres', '-d', $proofDatabase, '-j', '4',
            '--exit-on-error', '--no-owner', '--no-privileges', '/tmp/add-proof.dump'
        ))
        $actual = Get-BackupFacts -FailureText 'The restored backup could not be counted' -Arguments @(
            'exec', '-i', $name, 'psql', '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-U', 'postgres', '-d', $proofDatabase
        )
        $differences = @(Compare-BackupFacts $ExpectedFacts $actual)
        if ($differences.Count -gt 0) { throw ('The restored backup is not complete: {0}.' -f ($differences -join '; ')) }
        return $actual
    }
    finally {
        if (-not (Remove-BackupProofContainer $name)) { Write-BackupLog 'WARN' ('{0} is still there; the next backup removes it' -f $name) }
    }
}

# Removes what the rules in backup-core.ps1 allow and says how many files that were.
function Remove-BackupOldFiles([string]$Folder, [int]$Keep, [string]$ProvenName) {
    $now = [DateTime]::UtcNow
    $files = @(Get-BackupFolderFiles $Folder)
    $names = @($files | ForEach-Object { $_.Name })
    $old = @(Select-BackupFilesToDelete -Names $names -Keep $Keep -ProvenName $ProvenName -UtcNow $now)
    $old += @(Select-BackupStalePartials -Files $files -UtcNow $now)
    foreach ($name in $old) {
        [IO.File]::Delete([IO.Path]::Combine($Folder, $name))
        Write-BackupLog 'INFO' ('removed the old file {0}' -f [IO.Path]::Combine($Folder, $name))
    }
    return $old.Count
}

function Open-BackupSecondServer {
    $shareRoot = Get-BackupShareRoot $settings.OffsiteDir
    if ($null -eq $shareRoot) { throw 'the folder in guard.json is not a network folder.' }
    if (-not [IO.File]::Exists($settings.OffsiteLoginFile)) { throw 'no login is stored for it. Run set-offsite-login.ps1.' }
    $text = [IO.File]::ReadAllText($settings.OffsiteLoginFile)
    $login = $null
    try { $login = Unprotect-BackupLogin $text } catch { throw 'the stored login cannot be opened. Run set-offsite-login.ps1 again.' }
    $drive = Connect-BackupShare $shareRoot $login
    return [pscustomobject]@{ Drive = $drive; ShareRoot = $shareRoot }
}

# Everything happens inside one connection, which is closed again at the end.
function Invoke-BackupSecondCopy($Copy, [bool]$Proven) {
    $name = [IO.Path]::GetFileName($Copy.Path)
    $final = [IO.Path]::Combine($settings.OffsiteDir, $name)
    $partial = $final + '.partial'
    Start-BackupStep 'offsite'
    $server = Open-BackupSecondServer
    $finished = $false
    try {
        [void][IO.Directory]::CreateDirectory($settings.OffsiteDir)
        if ([IO.File]::Exists($final)) { throw ('{0} is already there and was not touched.' -f $final) }
        Copy-BackupFile -From $Copy.Path -To $partial -TimeoutSeconds $limits.Offsite
        $hashThere = Get-BackupFileHash -Path $partial -TimeoutSeconds $limits.Offsite -FromDisk
        if ($hashThere -cne $Copy.Sha256) { throw 'the copy there differs from the backup here.' }
        Move-BackupFile -From $partial -To $final
        $finished = $true
        $run.OffsiteAt = [DateTimeOffset]::Now
        Stop-BackupStep 'OK' ('{0} was read back and is the same' -f $final)
        if ($Proven) {
            try { [void](Remove-BackupOldFiles $settings.OffsiteDir $settings.KeepOffsite $name) }
            catch { Add-BackupProblem ('The backup is good on both servers, but old copies on the second server could not be removed: {0}' -f (Get-BackupErrorText $_)) }
        }
    }
    finally {
        # Left there, half a copy would keep a full disk full, and then every next copy fails.
        if (-not $finished) { try { [IO.File]::Delete($partial) } catch { } }
        Disconnect-BackupShare $server.Drive $server.ShareRoot
    }
}

# What a real run would do next, without doing it.
function Show-BackupPlan([string]$Container) {
    Start-BackupStep 'plan'
    if ($ExistingContainerDump.Length -gt 0) {
        Write-BackupLog 'INFO' ('plan: {0} would be used, written {1}' -f $ExistingContainerDump, (Get-BackupExistingStamp $Container $ExistingContainerDump))
    }
    $new = Get-BackupFileName $runStamp
    $names = @($new)
    if ([IO.Directory]::Exists($settings.LocalDir)) { $names += @(Get-BackupFolderFiles $settings.LocalDir | ForEach-Object { $_.Name }) }
    $old = @(Select-BackupFilesToDelete -Names $names -Keep $settings.KeepLocal -ProvenName $new -UtcNow ([DateTime]::UtcNow))
    Stop-BackupStep 'OK' ('a real run would write to {0} and then remove {1} old backups there' -f $settings.LocalDir, $old.Count)
    if ($SkipOffsite -or $settings.OffsiteDir.Length -eq 0) { return }
    Start-BackupStep 'offsite'
    try {
        $server = Open-BackupSecondServer
        try { $found = @(Get-BackupFolderFiles $settings.OffsiteDir).Count }
        finally { Disconnect-BackupShare $server.Drive $server.ShareRoot }
        Stop-BackupStep 'OK' ('the login for {0} works, {1} files are there' -f $settings.OffsiteDir, $found)
    }
    catch { Add-BackupProblem ('The second server cannot be used: {0}' -f (Get-BackupErrorText $_)) }
}

function Invoke-BackupRun {
    Wait-BackupDeployEnd
    $live = Invoke-BackupPreflight

    Start-BackupStep 'facts'
    $facts = $expectedFacts
    if ($ExistingContainerDump.Length -eq 0) {
        $facts = Get-BackupFacts -FailureText 'The live database could not be counted' -Arguments @(
            'exec', '-i', $live.Id, 'sh', '-c', 'exec psql -X -q -A -t -v ON_ERROR_STOP=1 -U $POSTGRES_USER -d $POSTGRES_DB'
        )
    }
    if ($null -eq $facts) { Stop-BackupStep 'OK' 'none were given, and there is no restore test' }
    else { Stop-BackupStep 'OK' (Format-BackupFacts $facts) }

    if ($DryRun) { Show-BackupPlan $live.Id; return }

    $copy = Save-BackupHostCopy $live.Id

    if ($SkipRestoreProof) { Write-BackupLog 'INFO' 'proof: skipped on request, so old backups stay' }
    else {
        Start-BackupStep 'proof'
        try { $restored = Invoke-BackupRestoreProof -HostFile $copy.Partial -ImageId $live.ImageId -ExpectedFacts $facts }
        catch {
            Write-BackupLog 'WARN' ('proof: the unproven backup is kept as {0}' -f $copy.Partial)
            throw
        }
        $run.ProofAt = [DateTimeOffset]::Now
        Stop-BackupStep 'OK' ('restored and complete: {0}' -f (Format-BackupFacts $restored))
    }
    # Only now it gets the name of a finished backup. So a power cut during the restore test
    # cannot leave an untested file that looks good and later pushes a good one out.
    Move-BackupFile -From $copy.Partial -To $copy.Path
    $run.File = $copy.Path
    $run.Bytes = $copy.Bytes
    $run.Sha256 = $copy.Sha256
    $run.BackupOk = $true
    $proven = $null -ne $run.ProofAt

    if ($SkipOffsite) { Write-BackupLog 'INFO' 'offsite: skipped on request' }
    elseif ($config.State -eq 'Broken') { Add-BackupProblem 'The backup on this server is good, but there is no second copy: guard.json cannot be read.' }
    elseif ($settings.OffsiteDir.Length -eq 0) { Write-BackupLog 'INFO' 'offsite: no second server is set up' }
    else {
        try { Invoke-BackupSecondCopy $copy $proven }
        catch { Add-BackupProblem ('The backup on this server is good, but the second copy failed: {0}' -f (Get-BackupErrorText $_)) }
    }

    if ($proven) {
        Start-BackupStep 'retention'
        try {
            $count = Remove-BackupOldFiles $settings.LocalDir $settings.KeepLocal ([IO.Path]::GetFileName($copy.Path))
            Stop-BackupStep 'OK' ('{0} old files removed, the newest {1} backups stay' -f $count, $settings.KeepLocal)
        }
        catch { Add-BackupProblem ('The backup is good, but old backups could not be removed: {0}' -f (Get-BackupErrorText $_)) }
    }
}

# ---------------------------------------------------------------------------

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host 'Run this in an administrator PowerShell window.'
    exit 1
}
foreach ($folder in @('state', 'logs')) { [void][IO.Directory]::CreateDirectory((Join-Path $Root $folder)) }

# A wrong command line is not a failed night, so it is refused before anything is recorded.
$startedAt = [DateTimeOffset]::Now
$runStamp = New-BackupStamp $startedAt.UtcDateTime
$expectedFacts = $null
$lock = $null
try {
    if ($ExistingContainerDump.Length -gt 0) {
        if (-not (Test-BackupContainerPath $ExistingContainerDump)) { throw 'ExistingContainerDump must be a path inside the postgres container, like /tmp/name.dump.' }
        if ($ExpectedFactsJson.Length -gt 0) { $expectedFacts = Read-BackupExpectedFacts $ExpectedFactsJson }
        elseif (-not $SkipRestoreProof) { throw 'ExistingContainerDump also needs ExpectedFactsJson, the counts from before that dump.' }
    }
    elseif ($ExpectedFactsJson.Length -gt 0) { throw 'ExpectedFactsJson only goes together with ExistingContainerDump.' }
    $lock = Enter-BackupLock
}
catch {
    Write-BackupLog 'FAILED' (Get-BackupErrorText $_)
    exit 1
}
if ($null -eq $lock) {
    Write-BackupLog 'INFO' 'another backup is running, so this one stops here'
    exit 0
}

$previousStatus = $null
$config = $null
$settings = $null
$failure = ''
$ended = $false
$exitCode = 1
try {
    $previousStatus = (Read-BackupJsonFile $statusFile).Data
    $config = Read-BackupJsonFile $configFile
    $settings = Get-BackupSettings $config.Data $Root
    if ($DryRun) { Write-BackupLog 'INFO' 'dry run started: nothing will be changed' }
    else {
        Save-BackupStatus (New-BackupStartStatus $previousStatus $startedAt)
        Write-BackupLog 'INFO' ('backup {0} started' -f $runStamp)
    }
    if ($config.State -eq 'Broken') { Write-BackupLog 'WARN' 'guard.json cannot be read, so the standard settings are used' }
    Invoke-BackupRun
    $ended = $true
}
catch {
    $failure = Get-BackupErrorText $_
    if ($run.Step.Length -gt 0) { Stop-BackupStep 'FAILED' $failure } else { Write-BackupLog 'FAILED' $failure }
}
finally {
    # Also reached when somebody presses Ctrl+C; then neither of the two is set.
    if (-not $ended -and $failure.Length -eq 0) { $failure = 'The backup was stopped before it was finished.' }
    $problems = @()
    if ($failure.Length -gt 0) { $problems += $failure }
    $problems += $run.Problems
    $run.Seconds['total'] = [Math]::Round(([DateTimeOffset]::Now - $startedAt).TotalSeconds, 1)
    if ($problems.Count -eq 0) { $exitCode = 0 }
    elseif ($run.BackupOk -or ($DryRun -and $ended)) { $exitCode = 2 }
    if (-not $DryRun) {
        $result = @{
            BackupOk   = $run.BackupOk
            FinishedAt = [DateTimeOffset]::Now
            ProofAt    = $run.ProofAt
            OffsiteAt  = $run.OffsiteAt
            Error      = ($problems -join ' ')
            File       = $run.File
            Bytes      = $run.Bytes
            Sha256     = $run.Sha256
            Seconds    = $run.Seconds
        }
        try { Save-BackupStatus (New-BackupEndStatus $previousStatus $startedAt $result) }
        catch {
            Write-BackupLog 'FAILED' ('the status file could not be written: {0}' -f (Get-BackupErrorText $_))
            if ($exitCode -eq 0) { $exitCode = 2 }
        }
    }
    $lock.ReleaseMutex()
    $lock.Dispose()
}
$total = Format-BackupNumber ($run.Seconds['total'] / 60)
if ($DryRun) { Write-BackupLog 'INFO' ('dry run finished, nothing was changed, exit code {0}' -f $exitCode) }
elseif ($run.BackupOk) { Write-BackupLog 'OK' ('backup {0} finished in {1} minutes, exit code {2}' -f $run.File, $total, $exitCode) }
else { Write-BackupLog 'FAILED' ('no new backup after {0} minutes, exit code {1}' -f $total, $exitCode) }
exit $exitCode
