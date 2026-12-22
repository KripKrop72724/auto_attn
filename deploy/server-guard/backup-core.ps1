<#
Shared code for the nightly backup of the ADD database. Dot-sourced by backup.ps1,
set-offsite-login.ps1 and tests\test-backup.ps1; it does nothing by itself.

Part 1 holds the decisions. They are pure: data in, data out, "now" is an argument.
Part 2 holds the few helpers that touch a file, a program, the stored login or the share.
#>
Set-StrictMode -Version 2

# ---------------------------------------------------------------------------
# Part 1: decisions
# ---------------------------------------------------------------------------

# Reads a value that may be missing. Under StrictMode a missing JSON property would throw.
function Get-BackupValue($InputObject, [string]$Name, $Default = $null) {
    $value = $null
    if ($InputObject -is [System.Collections.IDictionary]) {
        if ($InputObject.Contains($Name)) { $value = $InputObject[$Name] }
    }
    elseif ($null -ne $InputObject) {
        $property = $InputObject.PSObject.Properties[$Name]
        if ($null -ne $property) { $value = $property.Value }
    }
    if ($null -eq $value) { return $Default }
    return $value
}

# Whole number from the settings; the default when it is missing or out of range.
function Get-BackupNumber($Value, [int]$Default, [int]$Minimum, [int]$Maximum) {
    $text = [string]$Value
    if ($text -cnotmatch '^[0-9]{1,6}\z') { return $Default }
    $number = [int]$text
    if ($number -lt $Minimum -or $number -gt $Maximum) { return $Default }
    return $number
}

function Format-BackupNumber([double]$Value, [string]$Format = '0.0') {
    return $Value.ToString($Format, [Globalization.CultureInfo]::InvariantCulture)
}

function Format-BackupSize([long]$Bytes) {
    if ($Bytes -ge 1GB) { return ((Format-BackupNumber ($Bytes / 1GB) '0.00') + ' GB') }
    return ((Format-BackupNumber ($Bytes / 1MB) '0.0') + ' MB')
}

# One printable line: no line breaks, nothing outside ASCII, limited length.
function ConvertTo-BackupPlainLine([string]$Text, [int]$MaxLength = 400) {
    $line = [regex]::Replace($Text, '[^\x20-\x7E]+', ' ').Trim()
    if ($line.Length -gt $MaxLength) { $line = $line.Substring(0, $MaxLength) + '...' }
    return $line
}

# Times are kept as text with their offset. PowerShell 7 turns such text into a DateTime
# when it reads JSON, so a DateTime is written back in the same form.
function ConvertTo-BackupIsoText($Value) {
    if ($null -eq $Value) { return $null }
    if ($Value -is [DateTimeOffset] -or $Value -is [DateTime]) {
        return $Value.ToString('yyyy-MM-ddTHH:mm:sszzz', [Globalization.CultureInfo]::InvariantCulture)
    }
    $text = ([string]$Value).Trim()
    if ($text.Length -eq 0) { return $null }
    return $text
}

function Format-BackupLogLine([DateTimeOffset]$Time, [string]$Level, [string]$Message) {
    return ('{0} {1} {2}' -f (ConvertTo-BackupIsoText $Time), $Level.PadRight(6), (ConvertTo-BackupPlainLine $Message))
}

function New-BackupStamp([DateTime]$UtcNow) {
    return $UtcNow.ToString("yyyyMMdd'T'HHmmss'Z'", [Globalization.CultureInfo]::InvariantCulture)
}

function ConvertFrom-BackupStamp([string]$Stamp) {
    if ($Stamp -cnotmatch '^[0-9]{8}T[0-9]{6}Z\z') { return $null }
    $styles = [Globalization.DateTimeStyles]'AssumeUniversal, AdjustToUniversal'
    $time = [DateTime]::MinValue
    $valid = [DateTime]::TryParseExact($Stamp, "yyyyMMdd'T'HHmmss'Z'", [Globalization.CultureInfo]::InvariantCulture, $styles, [ref]$time)
    if (-not $valid) { return $null }
    return $time
}

function Get-BackupFileName([string]$Stamp) { return ('add-{0}.dump' -f $Stamp) }
function Get-BackupContainerDump([string]$Stamp) { return ('/tmp/add-nightly-{0}.dump' -f $Stamp) }
function Get-BackupProofName([string]$Stamp) { return ('add-restore-proof-{0}' -f $Stamp) }

# The UTC time in the name of a backup, or nothing when the name is not exactly ours.
function Get-BackupFileTime([string]$Name) {
    if ($Name -cmatch '^add-([0-9]{8}T[0-9]{6}Z)\.dump\z') { return (ConvertFrom-BackupStamp $Matches[1]) }
    return $null
}

# A path that is safe to hand to a command inside the container.
function Test-BackupContainerPath([string]$Path) {
    return ($Path -cmatch '^/[A-Za-z0-9][A-Za-z0-9._/-]{1,200}\z' -and $Path -notmatch '\.\.')
}

# Only files that this backup made itself may be deleted inside the container.
function Test-BackupOwnContainerDump([string]$Path) {
    return ($Path -cmatch '^/tmp/add-nightly-[A-Za-z0-9._-]{1,100}\z')
}

# Names of old backups that may go, oldest first.
# - Only names that are exactly add-<yyyyMMddTHHmmssZ>.dump are looked at.
# - Names from the future (a wrong clock) are neither counted nor chosen.
# - The backup that was just proven is never chosen; if it is not there, nothing is.
# - The newest $Keep stay, and never fewer than three.
function Select-BackupFilesToDelete([string[]]$Names, [int]$Keep, [string]$ProvenName, [DateTime]$UtcNow) {
    if ($Keep -lt 3) { $Keep = 3 }
    $known = @()
    foreach ($name in $Names) {
        $time = Get-BackupFileTime $name
        if ($null -eq $time -or $time -gt $UtcNow.AddMinutes(10)) { continue }
        $known += [pscustomobject]@{ Name = $name; Time = $time }
    }
    if (@($known | Where-Object { $_.Name -ceq $ProvenName }).Count -ne 1) { return }
    $known = @($known | Sort-Object -Property Time -Descending)
    $old = @()
    for ($index = $Keep; $index -lt $known.Count; $index++) {
        if ($known[$index].Name -cne $ProvenName) { $old += $known[$index].Name }
    }
    [Array]::Reverse($old)
    return $old
}

# Names of our own unfinished files that nobody will finish any more. Takes FileInfo objects.
function Select-BackupStalePartials([object[]]$Files, [DateTime]$UtcNow, [int]$MaxAgeHours = 24) {
    foreach ($file in $Files) {
        if ($file.Name -cnotmatch '^add-[0-9]{8}T[0-9]{6}Z\.dump\.partial\z') { continue }
        if (($UtcNow - $file.LastWriteTimeUtc).TotalHours -gt $MaxAgeHours) { $file.Name }
    }
}

# Names of our own test containers that an interrupted run left behind.
function Select-BackupStaleProofs([string[]]$Names, [DateTime]$UtcNow, [int]$MaxAgeHours = 6) {
    foreach ($name in $Names) {
        $time = $null
        if ($name -cmatch '^add-restore-proof-([0-9]{8}T[0-9]{6}Z)\z') { $time = ConvertFrom-BackupStamp $Matches[1] }
        if ($null -ne $time -and ($UtcNow - $time).TotalHours -gt $MaxAgeHours) { $name }
    }
}

# Read-only counts from one moment. Temporary tables are left out: a dump has none.
function Get-BackupFactsSql {
    return @'
SET statement_timeout = '300s';
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT 'revision', string_agg(version_num, ',' ORDER BY version_num) FROM alembic_version;
SELECT 'events', count(*), coalesce(max(id), 0) FROM add_attendance_events;
SELECT 'connectors', count(*) FROM add_connectors;
SELECT 'tables', count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE c.relkind IN ('r', 'p', 'm') AND c.relpersistence <> 't'
   AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_';
COMMIT;
'@
}

function New-BackupFacts($Revision, $Events, $MaxEventId, $Connectors, $Tables) {
    if (([string]$Revision) -cnotmatch '^[A-Za-z0-9_.,-]{1,200}\z') { throw 'The facts about the database are incomplete: revision is missing.' }
    $numbers = [ordered]@{ events = $Events; maxEventId = $MaxEventId; connectors = $Connectors; tables = $Tables }
    foreach ($name in $numbers.Keys) {
        if (([string]$numbers[$name]) -cnotmatch '^[0-9]{1,18}\z') { throw ('The facts about the database are incomplete: {0} is missing.' -f $name) }
    }
    return [pscustomobject]@{
        revision   = [string]$Revision
        events     = [long]$Events
        maxEventId = [long]$MaxEventId
        connectors = [long]$Connectors
        tables     = [long]$Tables
    }
}

# Reads the answer of psql to Get-BackupFactsSql.
function ConvertFrom-BackupFactsOutput([string]$Text) {
    $revision = ''; $events = ''; $maxEventId = ''; $connectors = ''; $tables = ''
    foreach ($line in ($Text -split '\r?\n')) {
        if ($line -cmatch '^revision\|(.+)\z') { $revision = $Matches[1] }
        elseif ($line -cmatch '^events\|([0-9]+)\|([0-9]+)\z') { $events = $Matches[1]; $maxEventId = $Matches[2] }
        elseif ($line -cmatch '^connectors\|([0-9]+)\z') { $connectors = $Matches[1] }
        elseif ($line -cmatch '^tables\|([0-9]+)\z') { $tables = $Matches[1] }
    }
    return (New-BackupFacts -Revision $revision -Events $events -MaxEventId $maxEventId -Connectors $connectors -Tables $tables)
}

# Reads {"revision":"...","events":1,"maxEventId":1,"connectors":1,"tables":1}.
# Windows PowerShell loses the double quotes when it hands such text to a new
# powershell.exe, so {revision:...,events:1} is understood as well.
function ConvertFrom-BackupFactsJson([string]$Text) {
    $data = $null
    try { $data = $Text | ConvertFrom-Json } catch { $data = $null }
    $found = @{}
    foreach ($name in @('revision', 'events', 'maxEventId', 'connectors', 'tables')) {
        $found[$name] = Get-BackupValue $data $name
        $pattern = '\b' + $name + '\b["'']?\s*[:=]\s*["'']?([A-Za-z0-9_.-]+)'
        if ($null -eq $found[$name] -and $Text -match $pattern) { $found[$name] = $Matches[1] }
    }
    return (New-BackupFacts -Revision $found['revision'] -Events $found['events'] -MaxEventId $found['maxEventId'] -Connectors $found['connectors'] -Tables $found['tables'])
}

function Format-BackupFacts($Facts) {
    return ('version {0}, {1} attendance records, highest id {2}, {3} devices, {4} tables' -f $Facts.revision, $Facts.events, $Facts.maxEventId, $Facts.connectors, $Facts.tables)
}

# One short phrase for each thing that is missing in the restored copy; nothing when it is
# complete. The live database keeps growing, so the copy may hold more than was counted.
function Compare-BackupFacts($Expected, $Actual) {
    if ($Actual.revision -cne $Expected.revision) { 'database version {0} instead of {1}' -f $Actual.revision, $Expected.revision }
    if ($Actual.tables -ne $Expected.tables) { '{0} tables instead of {1}' -f $Actual.tables, $Expected.tables }
    if ($Actual.events -lt $Expected.events) { '{0} attendance records, expected at least {1}' -f $Actual.events, $Expected.events }
    if ($Actual.maxEventId -lt $Expected.maxEventId) { 'highest attendance id {0}, expected at least {1}' -f $Actual.maxEventId, $Expected.maxEventId }
    if ($Actual.connectors -lt $Expected.connectors) { '{0} devices, expected at least {1}' -f $Actual.connectors, $Expected.connectors }
}

# A sudden small backup usually means missing data. Without an earlier one only the
# one-megabyte floor counts.
function Test-BackupSize([long]$Bytes, $PreviousBytes, [int]$MinimumPercent = 50) {
    if ($Bytes -lt 1MB) { return $false }
    $previous = $PreviousBytes -as [long]
    if ($null -eq $previous -or $previous -le 0) { return $true }
    return (($Bytes * 100.0) -ge ($previous * [double]$MinimumPercent))
}

# state\backup-status.json while a backup runs: everything known from before stays.
function New-BackupStartStatus($Previous, $StartedAt) {
    return [ordered]@{
        lastAttempt      = (ConvertTo-BackupIsoText $StartedAt)
        lastSuccess      = (ConvertTo-BackupIsoText (Get-BackupValue $Previous 'lastSuccess'))
        lastRestoreProof = (ConvertTo-BackupIsoText (Get-BackupValue $Previous 'lastRestoreProof'))
        lastOffsite      = (ConvertTo-BackupIsoText (Get-BackupValue $Previous 'lastOffsite'))
        lastError        = (Get-BackupValue $Previous 'lastError')
        file             = (Get-BackupValue $Previous 'file')
        bytes            = (Get-BackupValue $Previous 'bytes')
        sha256           = (Get-BackupValue $Previous 'sha256')
        seconds          = (Get-BackupValue $Previous 'seconds' ([ordered]@{}))
        running          = $true
    }
}

# The same file after the run. $Result holds BackupOk, FinishedAt, ProofAt, OffsiteAt, Error,
# File, Bytes, Sha256 and Seconds. After a failed run the last good backup stays listed.
function New-BackupEndStatus($Previous, $StartedAt, $Result) {
    $status = New-BackupStartStatus -Previous $Previous -StartedAt $StartedAt
    $status.running = $false
    $status.seconds = Get-BackupValue $Result 'Seconds' ([ordered]@{})
    $problem = ([string](Get-BackupValue $Result 'Error' '')).Trim()
    $status.lastError = $null
    if ($problem.Length -gt 0) { $status.lastError = $problem }
    # The guard only looks at lastSuccess, so a backup without a restore test must not move it.
    $proofAt = ConvertTo-BackupIsoText (Get-BackupValue $Result 'ProofAt')
    if ((Get-BackupValue $Result 'BackupOk' $false) -and $null -ne $proofAt) {
        $status.lastSuccess = ConvertTo-BackupIsoText (Get-BackupValue $Result 'FinishedAt')
        $status.file = Get-BackupValue $Result 'File'
        $status.bytes = Get-BackupValue $Result 'Bytes'
        $status.sha256 = Get-BackupValue $Result 'Sha256'
    }
    if ($null -ne $proofAt) { $status.lastRestoreProof = $proofAt }
    $offsiteAt = ConvertTo-BackupIsoText (Get-BackupValue $Result 'OffsiteAt')
    if ($null -ne $offsiteAt) { $status.lastOffsite = $offsiteAt }
    return $status
}

# Every setting has a default, so a missing or broken guard.json never stops a backup.
function Get-BackupSettings($Config, [string]$Root) {
    $backup = Get-BackupValue $Config 'backup'
    $dockerExe = ([string](Get-BackupValue $Config 'dockerExe' '')).Trim()
    if ($dockerExe -notmatch '^[A-Za-z]:\\.+\.exe\z') { $dockerExe = 'C:\Program Files\Docker\Docker\resources\bin\docker.exe' }
    $project = [string](Get-BackupValue $Config 'composeProject' '')
    if ($project -cnotmatch '^[a-z0-9][a-z0-9_-]{0,100}\z') { $project = 'attendance-device-dashboard' }
    $localDir = ([string](Get-BackupValue $backup 'localDir' '')).Trim()
    if ($localDir -notmatch '^[A-Za-z]:\\.+') { $localDir = 'C:\ProgramData\StateLife\AttendanceDeviceDashboard\backups\nightly' }
    $loginFile = ([string](Get-BackupValue $backup 'offsiteCredentialFile' '')).Trim()
    if ($loginFile.Length -eq 0) { $loginFile = $Root.TrimEnd('\') + '\config\offsite.cred' }
    return [pscustomobject]@{
        DockerExe        = $dockerExe
        ComposeProject   = $project
        LocalDir         = $localDir.TrimEnd('\')
        KeepLocal        = (Get-BackupNumber (Get-BackupValue $backup 'keepLocal') 7 3 365)
        KeepOffsite      = (Get-BackupNumber (Get-BackupValue $backup 'keepOffsite') 14 3 365)
        OffsiteDir       = ([string](Get-BackupValue $backup 'offsiteDir' '')).Trim().TrimEnd('\')
        OffsiteLoginFile = $loginFile
    }
}

# Quotes one argument the way Windows programs split their command line.
function ConvertTo-BackupNativeArgument([string]$Value) {
    if ($Value.Length -gt 0 -and $Value -notmatch '[\s"]') { return $Value }
    $quoted = [regex]::Replace($Value, '(\\*)"', '$1$1\"')
    $quoted = [regex]::Replace($quoted, '(\\+)\z', '$1$1')
    return ('"' + $quoted + '"')
}

function Join-BackupNativeArguments([string[]]$Values) {
    $quoted = @()
    foreach ($value in $Values) { $quoted += (ConvertTo-BackupNativeArgument $value) }
    return ($quoted -join ' ')
}

# Runs inside the postgres container, which knows its own user and database name. The
# "timeout" there ends the dump even when docker.exe on this side was stopped.
function Get-BackupDumpCommand([string]$ContainerPath, [int]$TimeoutSeconds) {
    return ('umask 077; exec timeout {0} pg_dump -Fc --compress=zstd:3 --lock-wait-timeout=120000 -U $POSTGRES_USER -d $POSTGRES_DB -f {1}' -f $TimeoutSeconds, $ContainerPath)
}

# A throwaway database server: no network, its own storage, limited memory. It may lose its
# data in a crash, which is fine here and makes the restore much faster.
function Get-BackupProofArguments([string]$Name, [string]$ImageId) {
    $arguments = @(
        'run', '--detach', '--pull', 'never', '--name', $Name, '--label', 'statelife.guard=restore-proof',
        '--network', 'none', '--memory', '12g', '--cpus', '8', '--shm-size', '2g',
        '--env', 'POSTGRES_HOST_AUTH_METHOD=trust', $ImageId, 'postgres'
    )
    foreach ($option in @(
        'fsync=off', 'full_page_writes=off', 'synchronous_commit=off', 'wal_level=minimal', 'max_wal_senders=0',
        'max_wal_size=16GB', 'shared_buffers=2GB', 'maintenance_work_mem=1GB', 'autovacuum=off'
    )) { $arguments += @('-c', $option) }
    return $arguments
}

# Free bytes from the answer of "df -Pk <folder>".
function Get-BackupDfAvailableBytes([string]$Text) {
    if ($Text -match '\s[0-9]+\s+[0-9]+\s+([0-9]+)\s+[0-9]+%\s') { return ([long]$Matches[1] * 1024) }
    throw 'The free space inside Docker could not be read.'
}

# One entry for each running Runner.Worker.exe: the path of the program. An empty path means
# Windows did not tell, so an ADD update cannot be ruled out. Other runners do not count.
function Test-BackupDeployRunning([string[]]$WorkerPaths) {
    foreach ($path in $WorkerPaths) {
        if ([string]::IsNullOrEmpty($path)) { return $true }
        if ($path.StartsWith('C:\actions-runner\', [StringComparison]::OrdinalIgnoreCase)) { return $true }
    }
    return $false
}

# \\server\share\folder gives \\server\share; nothing when it is not a network folder.
function Get-BackupShareRoot([string]$Path) {
    if ($Path -match '\\\.\.?(\\|\z)') { return $null }
    if ($Path -match '^(\\\\[A-Za-z0-9][A-Za-z0-9._-]*\\[^\\/:*?"<>|]+)(\\[^/:*?"<>|]+)?\z') { return $Matches[1] }
    return $null
}

# Changes only the two settings of the second copy; everything else in guard.json stays.
function Set-BackupOffsiteInConfig($Config, [string]$OffsiteDir, [string]$CredentialFile) {
    if ($null -eq $Config) { $Config = New-Object PSObject }
    $backup = Get-BackupValue $Config 'backup'
    if ($null -eq $backup) {
        $backup = New-Object PSObject
        $Config | Add-Member -MemberType NoteProperty -Name 'backup' -Value $backup -Force
    }
    $backup | Add-Member -MemberType NoteProperty -Name 'offsiteDir' -Value $OffsiteDir -Force
    $backup | Add-Member -MemberType NoteProperty -Name 'offsiteCredentialFile' -Value $CredentialFile -Force
    return $Config
}

# ---------------------------------------------------------------------------
# Part 2: helpers that touch files, programs, the stored login and the share
# ---------------------------------------------------------------------------

# The message of the real cause, not of the PowerShell wrapper around it.
function Get-BackupErrorText($ErrorRecord) {
    $cause = $ErrorRecord.Exception.GetBaseException()
    return (ConvertTo-BackupPlainLine $cause.Message)
}

# State is Ok, Missing or Broken.
function Read-BackupJsonFile([string]$Path) {
    if (-not [IO.File]::Exists($Path)) { return [pscustomobject]@{ State = 'Missing'; Data = $null } }
    $data = $null
    try { $data = [IO.File]::ReadAllText($Path) | ConvertFrom-Json } catch { $data = $null }
    if ($data -isnot [System.Management.Automation.PSCustomObject]) { return [pscustomobject]@{ State = 'Broken'; Data = $null } }
    return [pscustomobject]@{ State = 'Ok'; Data = $data }
}

# A virus scanner or a reader may hold a file for a moment, so a move is tried for a while.
function Move-BackupFile([string]$From, [string]$To, [switch]$Overwrite) {
    for ($attempt = 1; $true; $attempt++) {
        try {
            if ($Overwrite -and [IO.File]::Exists($To)) { [IO.File]::Replace($From, $To, [NullString]::Value) }
            else { [IO.File]::Move($From, $To) }
            return
        }
        catch {
            if ($attempt -ge 20) { throw }
            Start-Sleep -Milliseconds 500
        }
    }
}

# Readers see the old text or the new text, never half of it. The bytes are on the disk before
# the file gets its name; otherwise a power cut could leave a file that is full of zeros.
function Write-BackupTextFile([string]$Path, [string]$Text) {
    $temporary = '{0}.{1}.tmp' -f $Path, [Guid]::NewGuid().ToString('N')
    $bytes = (New-Object Text.UTF8Encoding($false)).GetBytes($Text)
    try {
        $stream = New-Object IO.FileStream($temporary, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write)
        try {
            $stream.Write($bytes, 0, $bytes.Length)
            $stream.Flush($true)
        }
        finally { $stream.Dispose() }
        Move-BackupFile -From $temporary -To $Path -Overwrite
    }
    finally {
        if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
    }
}

# Runs a program with a hard time limit. Both outputs are read while it runs, so a full
# pipe cannot block it. Nothing is thrown for a bad exit code; the caller decides.
function Invoke-BackupProcess([string]$FilePath, [string[]]$Arguments, [int]$TimeoutSeconds, [string]$InputText = '') {
    $utf8 = New-Object Text.UTF8Encoding($false)
    $start = New-Object Diagnostics.ProcessStartInfo
    $start.FileName = $FilePath
    $start.Arguments = Join-BackupNativeArguments $Arguments
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.StandardOutputEncoding = $utf8
    $start.StandardErrorEncoding = $utf8
    $process = New-Object Diagnostics.Process
    $process.StartInfo = $start
    try {
        [void]$process.Start()
        $outputTask = $process.StandardOutput.ReadToEndAsync()
        $errorTask = $process.StandardError.ReadToEndAsync()
        try {
            if ($InputText.Length -gt 0) {
                $bytes = $utf8.GetBytes($InputText)
                $process.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
                $process.StandardInput.BaseStream.Flush()
            }
            $process.StandardInput.Close()
        }
        catch [IO.IOException] {
            # The program ended before it read its input. Its exit code tells the rest.
        }
        $timedOut = -not $process.WaitForExit($TimeoutSeconds * 1000)
        if ($timedOut) {
            try { $process.Kill() } catch { }
            [void]$process.WaitForExit(15000)
        }
        try { [void][Threading.Tasks.Task]::WaitAll([Threading.Tasks.Task[]]@($outputTask, $errorTask), 30000) } catch { }
        $output = ''
        $errorText = ''
        if ("$($outputTask.Status)" -eq 'RanToCompletion') { $output = $outputTask.Result }
        if ("$($errorTask.Status)" -eq 'RanToCompletion') { $errorText = $errorTask.Result }
        $exitCode = -1
        if (-not $timedOut) { $exitCode = $process.ExitCode }
        $errorLines = @($errorText -split '\r?\n' | Where-Object { $_.Trim().Length -gt 0 })
        $firstErrorLine = ''
        if ($errorLines.Count -gt 0) { $firstErrorLine = ConvertTo-BackupPlainLine $errorLines[0] 200 }
        return [pscustomobject]@{
            ExitCode       = $exitCode
            TimedOut       = $timedOut
            Output         = $output
            ErrorLineCount = $errorLines.Count
            FirstErrorLine = $firstErrorLine
        }
    }
    finally { $process.Dispose() }
}

# Waits for one read or write, but never past the limit of the whole job.
function Wait-BackupTask($Task, $Clock, [int]$TimeoutSeconds) {
    $left = ([long]$TimeoutSeconds * 1000) - $Clock.ElapsedMilliseconds
    if ($left -lt 1 -or -not $Task.Wait([int]$left)) {
        throw ('stopped after {0} minutes' -f (Format-BackupNumber ($TimeoutSeconds / 60) '0.#'))
    }
}

function Read-BackupFileHash([string]$Path, $Options, $Clock, [int]$TimeoutSeconds) {
    try { $sha = New-Object Security.Cryptography.SHA256CryptoServiceProvider }
    catch { $sha = [Security.Cryptography.SHA256]::Create() }
    $stream = $null
    try {
        $stream = New-Object IO.FileStream($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read, 65536, $Options)
        $buffer = New-Object byte[] 4194304
        # Counts down instead of reading until nothing comes: without buffering, a read that
        # starts at the end of the file is an error.
        $remaining = $stream.Length
        while ($remaining -gt 0) {
            $task = $stream.ReadAsync($buffer, 0, $buffer.Length)
            Wait-BackupTask $task $Clock $TimeoutSeconds
            $count = $task.Result
            if ($count -le 0) { throw 'the file ended too early' }
            [void]$sha.TransformBlock($buffer, 0, $count, $null, 0)
            $remaining -= $count
        }
        [void]$sha.TransformFinalBlock($buffer, 0, 0)
        return ([BitConverter]::ToString($sha.Hash).Replace('-', '').ToLowerInvariant())
    }
    finally {
        if ($null -ne $stream) { $stream.Dispose() }
        $sha.Dispose()
    }
}

# SHA-256 of a file, with a hard time limit. -FromDisk asks for the bytes on the other
# server instead of the ones this computer still remembers; where that is refused, the file
# is read in the normal way.
function Get-BackupFileHash([string]$Path, [int]$TimeoutSeconds, [switch]$FromDisk) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    if ($FromDisk) {
        $noBuffering = [Enum]::ToObject([IO.FileOptions], 0x20000000)
        try { return (Read-BackupFileHash $Path $noBuffering $clock $TimeoutSeconds) } catch { }
    }
    return (Read-BackupFileHash $Path ([IO.FileOptions]::SequentialScan) $clock $TimeoutSeconds)
}

# Copies a file with a hard time limit. Write-through keeps the other server from collecting
# gigabytes in memory and then needing minutes to put them on its disk.
function Copy-BackupFile([string]$From, [string]$To, [int]$TimeoutSeconds) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $reader = $null
    $writer = $null
    try {
        $reader = New-Object IO.FileStream($From, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read, 65536, [IO.FileOptions]::SequentialScan)
        $writer = New-Object IO.FileStream($To, [IO.FileMode]::Create, [IO.FileAccess]::Write, [IO.FileShare]::None, 65536, [IO.FileOptions]::WriteThrough)
        $buffer = New-Object byte[] 4194304
        while ($true) {
            $count = $reader.Read($buffer, 0, $buffer.Length)
            if ($count -le 0) { break }
            Wait-BackupTask ($writer.WriteAsync($buffer, 0, $count)) $clock $TimeoutSeconds
        }
    }
    finally {
        if ($null -ne $writer) { $writer.Dispose() }
        if ($null -ne $reader) { $reader.Dispose() }
    }
}

function Import-BackupDataProtection {
    foreach ($assembly in @('System.Security', 'System.Security.Cryptography.ProtectedData')) {
        if ('System.Security.Cryptography.ProtectedData' -as [type]) { return }
        try { Add-Type -AssemblyName $assembly } catch { }
    }
    if (-not ('System.Security.Cryptography.ProtectedData' -as [type])) { throw 'Windows data protection is not available on this computer.' }
}

# The text for config\offsite.cred. Only this computer can open the password again (DPAPI,
# machine scope), and the rights on the file decide who on this computer may read it. The
# login that was stored on the ADD server on 22 December 2026 has the same form.
function Protect-BackupLogin([System.Management.Automation.PSCredential]$Credential) {
    Import-BackupDataProtection
    $scope = [Security.Cryptography.DataProtectionScope]::LocalMachine
    $entropy = New-Object byte[] 32
    $random = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $random.GetBytes($entropy) } finally { $random.Dispose() }
    $secret = [Text.Encoding]::Unicode.GetBytes((New-Object Net.NetworkCredential('', $Credential.Password)).Password)
    try { $protected = [Security.Cryptography.ProtectedData]::Protect($secret, $entropy, $scope) }
    finally { [Array]::Clear($secret, 0, $secret.Length) }
    $data = [ordered]@{
        v       = 1
        user    = $Credential.UserName
        entropy = [Convert]::ToBase64String($entropy)
        secret  = [Convert]::ToBase64String($protected)
    }
    return ($data | ConvertTo-Json)
}

function Unprotect-BackupLogin([string]$Text) {
    Import-BackupDataProtection
    $scope = [Security.Cryptography.DataProtectionScope]::LocalMachine
    $data = $Text | ConvertFrom-Json
    $user = [string](Get-BackupValue $data 'user' '')
    $entropy = [Convert]::FromBase64String([string](Get-BackupValue $data 'entropy' ''))
    $protected = [Convert]::FromBase64String([string](Get-BackupValue $data 'secret' ''))
    $secret = [Security.Cryptography.ProtectedData]::Unprotect($protected, $entropy, $scope)
    try {
        $password = New-Object Security.SecureString
        foreach ($character in [Text.Encoding]::Unicode.GetChars($secret)) { $password.AppendChar($character) }
        $password.MakeReadOnly()
    }
    finally { [Array]::Clear($secret, 0, $secret.Length) }
    return (New-Object System.Management.Automation.PSCredential($user, $password))
}

# Opens the network folder with its own login and returns the name for Disconnect-BackupShare.
function Connect-BackupShare([string]$ShareRoot, [System.Management.Automation.PSCredential]$Credential) {
    $server = $ShareRoot.TrimStart('\').Split('\')[0]
    $client = New-Object Net.Sockets.TcpClient
    $reachable = $false
    try { $reachable = $client.ConnectAsync($server, 445).Wait(20000) } catch { $reachable = $false } finally { $client.Close() }
    if (-not $reachable) { throw ('{0} cannot be reached over the network.' -f $server) }
    $name = 'AddCopy' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
    New-PSDrive -Name $name -PSProvider FileSystem -Root $ShareRoot -Credential $Credential -Scope Global | Out-Null
    return $name
}

function Disconnect-BackupShare([string]$Name, [string]$ShareRoot) {
    try { Remove-PSDrive -Name $Name -PSProvider FileSystem -Scope Global -Force } catch { }
    # Some versions of Windows PowerShell forget the drive but leave the connection open.
    try {
        $net = Join-Path $env:SystemRoot 'System32\net.exe'
        [void](Invoke-BackupProcess -FilePath $net -Arguments @('use', $ShareRoot, '/delete', '/y') -TimeoutSeconds 60)
    }
    catch { }
}
