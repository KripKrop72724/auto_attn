<#
.SYNOPSIS
Looks at the ADD server once, tells the owner when something is wrong and repairs what is safe.

.DESCRIPTION
Runs every minute as SYSTEM from the scheduled task "StateLife Server Guard", outside Docker, so it
keeps working when Docker is dead. The decisions are in guard-core.ps1; this file only looks,
remembers, acts and sends.

.EXAMPLE
.\guard.ps1 -DryRun
Looks and prints a table. Changes nothing, sends nothing, repairs nothing.

.EXAMPLE
.\guard.ps1 -SendTest
Sends one test message.
#>
[CmdletBinding()]
param(
    [string]$Root = 'C:\ProgramData\StateLife\ServerGuard',
    [switch]$DryRun,
    [switch]$SendTest
)
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
. (Join-Path $PSScriptRoot 'guard-core.ps1')

$script:RunClock = [System.Diagnostics.Stopwatch]::StartNew()
$script:RunLimitMs = 50000   # looking and acting must be over by then; only sending may take longer
$script:LogFolder = ''       # empty: log lines go to the screen
$script:RelayUrl = ''        # known here only so that it can be kept out of the log
$script:MessageCount = 0
$script:ExitCode = 0

# ---------------------------------------------------------------- log and files

function Write-GuardLog {
    [CmdletBinding()]
    param([string]$Text, [string]$Level = 'INFO')
    $culture = [System.Globalization.CultureInfo]::InvariantCulture
    $now = [DateTimeOffset]::Now
    $clean = Protect-LogText (ConvertTo-SafeText $Text 2000) $script:RelayUrl
    $line = '{0} {1,-5} {2}' -f $now.ToString('HH:mm:ss', $culture), $Level, $clean
    if ($script:LogFolder -eq '') { Write-Host $line; return }
    $path = Join-Path $script:LogFolder ('guard-{0}.log' -f $now.ToString('yyyy-MM-dd', $culture))
    for ($try = 1; $try -le 3; $try++) {
        try { [System.IO.File]::AppendAllText($path, $line + "`r`n"); return }
        catch { Start-Sleep -Milliseconds 100 }
    }
}

function Get-ErrorText {
    [CmdletBinding()]
    param($Problem)
    $text = ConvertTo-SafeText $Problem.Exception.GetBaseException().Message 300
    if ($null -eq $Problem.InvocationInfo) { return $text }
    return ('{0} (line {1})' -f $text, $Problem.InvocationInfo.ScriptLineNumber)
}

function Get-TimeLeft {
    # Milliseconds that one step may still use without breaking the limit of the whole run.
    [CmdletBinding()]
    param([int]$MostMs)
    $left = $script:RunLimitMs - [int]$script:RunClock.ElapsedMilliseconds
    return [math]::Max(0, [math]::Min($MostMs, $left))
}

function Remove-FileSafely {
    [CmdletBinding()]
    param([string]$Path)
    for ($try = 1; $try -le 3; $try++) {
        try { [System.IO.File]::Delete($Path); return $true }
        catch { Start-Sleep -Milliseconds 200 }
    }
    Write-GuardLog ('Could not delete {0}' -f [System.IO.Path]::GetFileName($Path)) 'WARN'
    return $false
}

function Move-FileAside {
    # Keeps a broken file for a later look, but only the newest five.
    [CmdletBinding()]
    param([string]$Path)
    try {
        if (-not [System.IO.File]::Exists($Path)) { return }
        $stamp = [DateTime]::UtcNow.ToString('yyyyMMddHHmmssfff', [System.Globalization.CultureInfo]::InvariantCulture)
        [System.IO.File]::Move($Path, ('{0}.{1}.bad' -f $Path, $stamp))
        $folder = [System.IO.Path]::GetDirectoryName($Path)
        $pattern = [System.IO.Path]::GetFileName($Path) + '.*.bad'
        $old = @([System.IO.Directory]::GetFiles($folder, $pattern) | Sort-Object -Descending | Select-Object -Skip 5)
        foreach ($file in $old) { [void](Remove-FileSafely $file) }
    }
    catch { Write-GuardLog ('A broken file could not be put aside: ' + (Get-ErrorText $_)) 'WARN' }
}

function Get-GuardPaths {
    [CmdletBinding()]
    param([string]$Root)
    $state = Join-Path $Root 'state'
    return @{
        config      = (Join-Path (Join-Path $Root 'config') 'guard.json')
        state       = $state
        stateFile   = (Join-Path $state 'guard-state.json')
        installed   = (Join-Path $state 'installed.json')
        backup      = (Join-Path $state 'backup-status.json')
        repair      = (Join-Path (Join-Path $Root 'repair') 'repair-result.json')
        maintenance = (Join-Path (Join-Path $Root 'flags') 'maintenance.json')
        outbox      = (Join-Path $Root 'outbox')
        logs        = (Join-Path $Root 'logs')
    }
}

function Read-Settings {
    [CmdletBinding()]
    param([string]$Path)
    $file = Read-TextFile $Path 262144
    $data = $null
    if ($file['status'] -eq 'ok') { $data = ConvertFrom-JsonText $file['text'] }
    try { $settings = Merge-GuardConfig $data }
    catch { $settings = Merge-GuardConfig $null }
    $script:RelayUrl = $settings['config']['relayUrl']
    return $settings
}

function Read-GuardState {
    # A missing or broken file means a fresh start. A broken one is kept aside.
    [CmdletBinding()]
    param([string]$Path, [bool]$LookOnly)
    $file = Read-TextFile $Path 4194304
    if ($file['status'] -eq 'ok') {
        $data = ConvertFrom-JsonText $file['text']
        if ((Get-Field $data 'alerts') -is [System.Collections.IDictionary]) { return (ConvertTo-GuardState $data) }
    }
    if ($file['status'] -ne 'missing') {
        Write-GuardLog 'The saved state is broken or could not be read. Starting fresh.' 'WARN'
        if ((-not $LookOnly) -and ($file['status'] -ne 'error')) { Move-FileAside $Path }
    }
    return (New-GuardState)
}

function Save-GuardState {
    [CmdletBinding()]
    param([string]$Path, [hashtable]$State)
    Save-TextFile $Path (ConvertTo-Json -InputObject $State -Depth 8)
}

function Get-InstallTime {
    # When the guard ran here for the first time. The first backup gets a day from then on.
    [CmdletBinding()]
    param([string]$Path, [bool]$LookOnly, [DateTimeOffset]$Now)
    $file = Read-TextFile $Path 4096
    if ($file['status'] -eq 'error') { return $Now }
    if ($file['status'] -eq 'ok') {
        $time = ConvertTo-Time (Get-Field (ConvertFrom-JsonText $file['text']) 'installedAt')
        $age = Get-MinutesBetween $time $Now
        if (($null -ne $age) -and ($age -ge -60)) { return $time }
    }
    if (-not $LookOnly) { Save-TextFile $Path (ConvertTo-Json -InputObject @{ installedAt = (Format-Iso $Now) }) }
    return $Now
}

function Read-Maintenance {
    [CmdletBinding()]
    param([string]$Path, [DateTimeOffset]$Now)
    $file = Read-TextFile $Path 65536
    if ($file['status'] -eq 'missing') { return (Get-MaintenanceState $null $Now) }
    return (Get-MaintenanceState $file['text'] $Now)
}

function Read-RepairResult {
    # A normal user can write into this folder, so a link to another place is not followed.
    [CmdletBinding()]
    param([string]$Path, [DateTimeOffset]$Now)
    $text = $null
    try {
        if ([System.IO.File]::Exists($Path)) {
            $link = [System.IO.File]::GetAttributes($Path) -band [System.IO.FileAttributes]::ReparsePoint
            if ([int]$link -eq 0) { $text = (Read-TextFile $Path 65536)['text'] }
        }
    }
    catch { Write-GuardLog ('The repair result could not be read: ' + (Get-ErrorText $_)) 'WARN' }
    return (ConvertFrom-RepairText $text $Now)
}

function Read-BackupCheck {
    # Writes one check for the backup, and one for its copy when a second computer is set up.
    [CmdletBinding()]
    param([string]$Path, $InstalledAt, [hashtable]$Limits, [DateTimeOffset]$Now)
    $status = $null
    $file = Read-TextFile $Path 262144
    if ($file['status'] -eq 'ok') {
        $status = ConvertFrom-JsonText $file['text']
        if ($null -eq $status) {
            # Perhaps it was read while it was being replaced, so it is read once more.
            Start-Sleep -Milliseconds 500
            $file = Read-TextFile $Path 262144
            $status = ConvertFrom-JsonText $file['text']
        }
    }
    $known = @{ Status = $status; Unreadable = ($file['status'] -eq 'error'); InstalledAt = $InstalledAt; Now = $Now }
    Get-BackupCheck @known -MaxAgeHours $Limits['maxAgeHours']
    if ($Limits['offsiteDir'] -ne '') { Get-BackupCheck @known -MaxAgeHours $Limits['maxOffsiteAgeHours'] -Id 'backup_offsite' }
}

# ---------------------------------------------------------------- looking

function Get-SystemFacts {
    # Memory with page files in KB, and minutes since Windows started. $null for what is not known.
    $facts = @{ totalKB = $null; freeKB = $null; uptimeMinutes = $null }
    try {
        $windows = Get-CimInstance -ClassName Win32_OperatingSystem -OperationTimeoutSec 8 -ErrorAction Stop `
            -Property TotalVirtualMemorySize, FreeVirtualMemory, LastBootUpTime
        $facts['totalKB'] = $windows.TotalVirtualMemorySize
        $facts['freeKB'] = $windows.FreeVirtualMemory
        $facts['uptimeMinutes'] = ([DateTime]::Now - $windows.LastBootUpTime).TotalMinutes
    }
    catch { Write-GuardLog ('Windows did not report its memory: ' + (Get-ErrorText $_)) 'WARN' }
    if ($null -eq $facts['uptimeMinutes']) {
        # This counter of the processor starts at zero when Windows starts.
        $facts['uptimeMinutes'] = [System.Diagnostics.Stopwatch]::GetTimestamp() / [System.Diagnostics.Stopwatch]::Frequency / 60
    }
    return $facts
}

function Get-DiskChecks {
    [CmdletBinding()]
    param([hashtable]$Limits)
    foreach ($drive in @($Limits.Keys | Sort-Object)) {
        $free = $null
        try {
            $info = New-Object System.IO.DriveInfo($drive.Substring(0, 1))
            if ($info.IsReady) { $free = $info.AvailableFreeSpace } else { $free = 'missing' }
        }
        catch { Write-GuardLog ('Disk {0} could not be read: {1}' -f $drive, (Get-ErrorText $_)) 'WARN' }
        Get-DiskCheck -Drive $drive -FreeBytes $free -WarnGB $Limits[$drive]
    }
}

function Get-TaskState {
    # Asks the Task Scheduler directly. That is quicker than the PowerShell commands for it and
    # still works when Windows management (WMI) does not.
    [CmdletBinding()]
    param([string]$TaskName)
    try {
        $service = New-Object -ComObject 'Schedule.Service'
        $service.Connect()
        $task = $service.GetFolder('\').GetTask($TaskName)
        $states = @{ 1 = 'disabled'; 2 = 'queued'; 3 = 'ready'; 4 = 'running' }
        $state = [int]$task.State
        if ($states.ContainsKey($state)) { return $states[$state] }
        return 'unknown'
    }
    catch {
        if ($_.Exception.GetBaseException().HResult -eq -2147024894) { return 'missing' }
        Write-GuardLog ('The task "{0}" could not be read: {1}' -f $TaskName, (Get-ErrorText $_)) 'WARN'
        return 'unknown'
    }
}

function Get-NewestWrite {
    # Reads only when the files were changed. What is in them is patient data and is never opened.
    [CmdletBinding()]
    param([string]$Folder, [string[]]$Names)
    $newest = $null
    foreach ($name in $Names) {
        try {
            $path = [System.IO.Path]::Combine($Folder, $name)
            if (-not [System.IO.File]::Exists($path)) { continue }
            $time = [DateTimeOffset]([System.IO.File]::GetLastWriteTime($path))
            if (($null -eq $newest) -or ($time.UtcTicks -gt $newest.UtcTicks)) { $newest = $time }
        }
        catch { Write-GuardLog ('A heartbeat file could not be read: ' + (Get-ErrorText $_)) 'WARN' }
    }
    return $newest
}

function Get-DeployRunning {
    # $true while the GitHub runner of ADD works on a job, $null when that is not certain.
    try {
        $paths = @(foreach ($worker in @(Get-Process -Name 'Runner.Worker' -ErrorAction SilentlyContinue)) {
            try { [string]$worker.MainModule.FileName } catch { '' }
        })
        return (Test-DeployRunning $paths)
    }
    catch {
        Write-GuardLog ('Could not find out if an ADD update is running: ' + (Get-ErrorText $_)) 'WARN'
        return $null
    }
}

function Get-UserSessionCheck {
    # Quser: result of quser.exe. When it does not list the user, the user's own desktop program
    # decides, so that a strange answer of quser.exe cannot raise a false alarm.
    [CmdletBinding()]
    param([hashtable]$Quser, [string]$User)
    if (Test-UserListed $Quser['output'] $User) { return (New-Check 'user_session' $true ('{0} is signed in' -f $User)) }
    try {
        foreach ($desktop in @(Get-Process -Name explorer -IncludeUserName -ErrorAction SilentlyContinue)) {
            $owner = [string]$desktop.UserName
            if ($owner.EndsWith('\' + $User, [System.StringComparison]::OrdinalIgnoreCase)) {
                return (New-Check 'user_session' $true ('{0} has a desktop' -f $User))
            }
        }
    }
    catch { Write-GuardLog ('The desktops could not be listed: ' + (Get-ErrorText $_)) 'WARN' }
    if ($Quser['started'] -and (-not $Quser['timedOut'])) {
        return (New-Check 'user_session' $false ('{0} is not signed in' -f $User))
    }
    return (New-Check 'user_session' $null 'could not find out who is signed in')
}

function Get-AddContainerCheck {
    [CmdletBinding()]
    param([hashtable]$Config, $DockerOk)
    if ($DockerOk -ne $true) { return (Get-ContainerCheck $null 'Docker does not answer') }
    $format = '{{.Names}}|{{.State}}|{{.Status}}|{{.Label \"com.docker.compose.service\"}}|{{.Label \"com.docker.compose.oneoff\"}}'
    $arguments = 'ps -a --filter "label=com.docker.compose.project={0}" --format "{1}"' -f $Config['composeProject'], $format
    $run = Invoke-NativeCommand $Config['dockerExe'] $arguments (Get-TimeLeft 15000)
    if ($run['timedOut'] -or ($run['exitCode'] -ne 0)) {
        return (Get-ContainerCheck $null ('the list could not be read: ' + (ConvertTo-SafeText $run['errors'] 120)))
    }
    $containers = @(ConvertFrom-ContainerText $run['output'])
    return (Get-ContainerCheck $containers)
}

function Get-AllChecks {
    [CmdletBinding()]
    param([hashtable]$Config, [hashtable]$Paths, $InstalledAt, [DateTimeOffset]$Now)

    # The slow questions are asked at the same time. A dead server costs 20 seconds that way.
    $docker = Start-NativeCommand $Config['dockerExe'] 'version --format "{{.Server.Version}}"'
    $quser = Start-NativeCommand ([System.IO.Path]::Combine([Environment]::SystemDirectory, 'quser.exe'))
    $api = Start-HttpCheck $Config['apiHealthUrl'] 10000
    $web = Start-HttpCheck $Config['webHealthUrl'] 10000
    $boxes = Start-HttpCheck $Config['boxStatusUrl'] 10000

    $system = Get-SystemFacts
    $memory = @(Get-MemoryChecks $system['totalKB'] $system['freeKB'] $Config['memoryWarnPercent'] $Config['memoryCriticalPercent'])
    $disks = @(Get-DiskChecks $Config['diskWarnGB'])
    $job = $Config['dialysis']
    $task = Get-TaskCheck (Get-TaskState $job['taskName'])
    $quiet = Get-QuietCheck (Get-NewestWrite $job['stateDir'] $job['heartbeatFiles']) $job['maxQuietMinutes'] $Now
    $backup = @(Read-BackupCheck $Paths['backup'] $InstalledAt $Config['backup'] $Now)
    $facts = @{
        uptimeMinutes = $system['uptimeMinutes']
        deployRunning = (Get-DeployRunning)
        repairRunning = $false
        repairResult  = (Read-RepairResult $Paths['repair'] $Now)
    }

    $apiCheck = Get-WebCheck 'add_api' (Complete-HttpCheck $api 10000)
    $webCheck = Get-WebCheck 'add_web' (Complete-HttpCheck $web 10000)
    $boxCheck = Get-BoxCheck (Complete-HttpCheck $boxes 10000) $Config['boxMinPercent']
    $user = Get-UserSessionCheck (Complete-NativeCommand $quser 10000) $Config['dockerUser']
    $engine = Get-DockerCheck (Complete-NativeCommand $docker 20000) 20
    $containers = Get-AddContainerCheck $Config $engine['ok']
    if ($engine['ok'] -ne $true) { $facts['repairRunning'] = ((Get-TaskState $Config['repairTaskName']) -eq 'running') }

    $checks = @($engine, $apiCheck, $webCheck, $containers, $boxCheck) + $memory + $disks + @($task, $quiet) + $backup + @($user)
    return @{ checks = $checks; facts = $facts }
}

# ---------------------------------------------------------------- acting

function Start-RepairTask {
    # Gives an empty text when the task was started, else the reason why not.
    [CmdletBinding()]
    param([string]$TaskName)
    try {
        $service = New-Object -ComObject 'Schedule.Service'
        $service.Connect()
        $task = $service.GetFolder('\').GetTask($TaskName)
        if (-not $task.Enabled) { return 'the task is switched off in Windows' }
        [void]$task.Run($null)
        return ''
    }
    catch { Write-GuardLog ('The repair task did not start at the first try: ' + (Get-ErrorText $_)) 'WARN' }
    try {
        Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop
        return ''
    }
    catch { return (Get-ErrorText $_) }
}

function Get-RunText {
    [CmdletBinding()]
    param([hashtable]$Run)
    if (-not $Run['started']) { return 'the program could not be started: ' + $Run['problem'] }
    if ($Run['timedOut']) { return 'no result within the time of this run' }
    if ($Run['exitCode'] -eq 0) { return 'done' }
    return 'failed: ' + (ConvertTo-SafeText $Run['errors'] 300)
}

function Start-AddContainer {
    [CmdletBinding()]
    param([string]$DockerExe, [string[]]$Names)
    $limit = Get-TimeLeft 25000
    if ($limit -lt 5000) { return 'no time left in this run' }
    return (Get-RunText (Invoke-NativeCommand $DockerExe ('start ' + ($Names -join ' ')) $limit))
}

function Clear-DockerFileCache {
    # Docker keeps files in memory to be quicker. This hands that memory back to Windows. No
    # program is stopped and no data is touched.
    [CmdletBinding()]
    param([string]$DockerExe, [string]$Container)
    $look = Invoke-NativeCommand $DockerExe ('inspect --type container --format "{{.Image}}" ' + $Container) (Get-TimeLeft 10000)
    $image = $look['output'].Trim()
    if ($image -notmatch '^sha256:[0-9a-f]{64}$') { return 'the image of the database container could not be read' }
    $limit = Get-TimeLeft 30000
    if ($limit -lt 5000) { return 'no time left in this run' }
    $arguments = 'run --rm --privileged --network none --entrypoint sh {0} -c "sync; echo 1 > /proc/sys/vm/drop_caches"' -f $image
    return (Get-RunText (Invoke-NativeCommand $DockerExe $arguments $limit))
}

# ---------------------------------------------------------------- queue and sending

function Add-OutboxMessage {
    # Every message becomes a file first, so nothing is lost when the internet is down.
    [CmdletBinding()]
    param([string]$Folder, [hashtable]$Message, [DateTimeOffset]$Now)
    $script:MessageCount = $script:MessageCount + 1
    $culture = [System.Globalization.CultureInfo]::InvariantCulture
    $stamp = $Now.UtcDateTime.ToString("yyyyMMdd'T'HHmmssfff'Z'", $culture)
    $id = $Message['id'] -replace '[^A-Za-z0-9_]', '_'
    $name = '{0}-{1:000}-{2}-{3}.json' -f $stamp, $script:MessageCount, $Message['kind'], $id
    $data = [ordered]@{
        v       = 1
        kind    = $Message['kind']
        id      = $Message['id']
        subject = $Message['subject']
        body    = $Message['body']
        host    = [Environment]::MachineName
        time    = (Format-Iso $Now)
    }
    Save-TextFile (Join-Path $Folder $name) (ConvertTo-Json -InputObject $data -Compress)
    if ($Message['kind'] -eq 'heartbeat') {
        # Only the newest sign of life is worth sending.
        foreach ($path in [System.IO.Directory]::GetFiles($Folder, '*-heartbeat-*.json')) {
            if ([System.IO.Path]::GetFileName($path) -ne $name) { [void](Remove-FileSafely $path) }
        }
    }
    return $name
}

function Get-OutboxItems {
    [CmdletBinding()]
    param([string]$Folder)
    foreach ($path in [System.IO.Directory]::GetFiles($Folder, '*.json')) {
        $name = [System.IO.Path]::GetFileName($path)
        $file = Read-TextFile $path 262144
        if (($file['status'] -eq 'missing') -or ($file['status'] -eq 'error')) { continue }
        $data = ConvertFrom-JsonText $file['text']
        if ((Get-Field $data 'kind' '') -eq '') {
            Write-GuardLog ('A message in the queue is broken and is put aside: {0}' -f $name) 'WARN'
            Move-FileAside $path
            continue
        }
        $time = ConvertTo-Time (Get-Field $data 'time')
        if ($null -eq $time) { $time = [DateTimeOffset]([System.IO.File]::GetLastWriteTime($path)) }
        @{ name = $name; time = $time }
    }
}

function Send-RelayMessage {
    # Posts one message. The relay answers with a redirect, which is followed by itself. Only a
    # final 200 with ok = true counts. answered: somebody replied, so the next message may work.
    [CmdletBinding()]
    param([string]$Url, [string]$Json, [int]$LimitMs)
    $result = @{ ok = $false; answered = $false; problem = '' }
    $client = $null
    try {
        Add-Type -AssemblyName System.Net.Http
        [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]::Tls12
        $handler = New-Object System.Net.Http.HttpClientHandler
        $handler.UseProxy = $false
        $client = New-Object System.Net.Http.HttpClient($handler)
        $client.Timeout = [TimeSpan]::FromMilliseconds($LimitMs)
        $client.MaxResponseContentBufferSize = 1048576
        $client.DefaultRequestHeaders.ExpectContinue = $false
        $content = New-Object System.Net.Http.StringContent($Json, [System.Text.Encoding]::UTF8, 'application/json')
        $task = $client.PostAsync($Url, $content)
        if (-not $task.Wait($LimitMs)) {
            $result['problem'] = 'no answer in {0} seconds' -f [int]($LimitMs / 1000)
            return $result
        }
        $result['answered'] = $true
        $response = $task.Result
        $status = [int]$response.StatusCode
        $answer = ConvertFrom-JsonText ($response.Content.ReadAsStringAsync().Result)
        if (($status -eq 200) -and ((Get-Field $answer 'ok' $false) -eq $true)) { $result['ok'] = $true }
        else { $result['problem'] = 'HTTP {0}, {1}' -f $status, (ConvertTo-SafeText (Get-Field $answer 'error' 'no reason given') 120) }
    }
    catch { $result['problem'] = Get-ErrorText $_ }
    finally { if ($null -ne $client) { $client.Dispose() } }
    return $result
}

function Send-Outbox {
    # Oldest first, at most 5 messages and 60 seconds. What fails stays for the next run. Only: send
    # just this one file. Sender: script block with (url, json, limit), so tests need no network.
    [CmdletBinding()]
    param([string]$Folder, [string]$RelayUrl, [DateTimeOffset]$Now, [scriptblock]$Sender, [string]$Only = '')
    $result = @{ sent = 0; failed = 0; dropped = 0; waiting = 0; problem = '' }
    $plan = Get-OutboxPlan -Items @(Get-OutboxItems $Folder) -Now $Now
    foreach ($name in $plan['drop']) {
        Write-GuardLog ('Dropped a message that waited for more than 48 hours: {0}' -f $name) 'WARN'
        if (Remove-FileSafely (Join-Path $Folder $name)) { $result['dropped'] = $result['dropped'] + 1 }
    }
    $result['waiting'] = $plan['waiting']
    if ($RelayUrl -eq '') {
        $result['problem'] = 'no relay address is set'
        return $result
    }
    $names = $plan['send']
    if ($Only -ne '') { $names = @($Only) }
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    foreach ($name in $names) {
        $left = 60000 - [int]$clock.ElapsedMilliseconds
        if ($left -lt 3000) { break }
        $path = Join-Path $Folder $name
        $file = Read-TextFile $path 262144
        if ($file['status'] -ne 'ok') { continue }
        $reply = & $Sender $RelayUrl $file['text'] $left
        if ($reply['ok']) {
            [void](Remove-FileSafely $path)
            $result['sent'] = $result['sent'] + 1
            $result['waiting'] = $result['waiting'] - 1
            if ($name -notlike '*-heartbeat-*') { Write-GuardLog ('Sent {0}' -f $name) }
            continue
        }
        $result['failed'] = $result['failed'] + 1
        $result['problem'] = $reply['problem']
        Write-GuardLog ('Could not send {0}: {1}' -f $name, $reply['problem']) 'WARN'
        # Nobody answered, so the other messages would not get through either.
        if (-not $reply['answered']) { break }
    }
    return $result
}

function Remove-OldFiles {
    [CmdletBinding()]
    param([hashtable]$Paths, [DateTimeOffset]$Now)
    $names = @(foreach ($path in [System.IO.Directory]::GetFiles($Paths['logs'], 'guard-*.log')) { [System.IO.Path]::GetFileName($path) })
    foreach ($name in @(Get-ExpiredLogNames -Names $names -Prefix 'guard' -Now $Now)) {
        [void](Remove-FileSafely (Join-Path $Paths['logs'] $name))
    }
    # Left behind by a run that was cut off, or put aside as broken.
    $limit = $Now.UtcDateTime.AddDays(-30)
    foreach ($folder in @($Paths['outbox'], $Paths['state'])) {
        foreach ($pattern in @('*.tmp', '*.bad')) {
            foreach ($path in [System.IO.Directory]::GetFiles($folder, $pattern)) {
                if ([System.IO.File]::GetLastWriteTimeUtc($path) -lt $limit) { [void](Remove-FileSafely $path) }
            }
        }
    }
}

# ---------------------------------------------------------------- one run

function Write-NoteOnce {
    # The same remark every minute would fill the log, so it is written only when it changes.
    [CmdletBinding()]
    param([hashtable]$State, [string]$Key, [string]$Text)
    $clean = ConvertTo-SafeText $Text 2000
    if ((Get-Field $State['notes'] $Key '') -eq $clean) { return }
    if ($clean -ne '') { Write-GuardLog $clean }
    $State['notes'][$Key] = $clean
}

function Invoke-GuardRun {
    # Looks, decides, acts and queues the messages. Gives the status line for the log.
    [CmdletBinding()]
    param([hashtable]$Settings, [hashtable]$Paths, [DateTimeOffset]$Now)
    $config = $Settings['config']
    $state = Read-GuardState $Paths['stateFile'] $false
    $installedAt = Get-InstallTime $Paths['installed'] $false $Now
    $maintenance = Read-Maintenance $Paths['maintenance'] $Now
    $seen = Get-AllChecks $config $Paths $installedAt $Now
    $checks = $seen['checks']
    $facts = $seen['facts']

    $question = @{ State = $state; Checks = $checks; Config = $config; Maintenance = $maintenance; Facts = $facts; Now = $Now }
    try { $plan = Get-RunPlan @question }
    catch {
        Write-GuardLog ('The saved state does not work and is put aside: ' + (Get-ErrorText $_)) 'ERROR'
        Move-FileAside $Paths['stateFile']
        $state = New-GuardState
        $question['State'] = $state
        $plan = Get-RunPlan @question
    }
    $next = $plan['state']
    $repair = $plan['repair']
    $containers = $plan['containers']
    $memory = $plan['memory']

    Write-NoteOnce $next 'config' ($Settings['problems'] -join '; ')
    Write-NoteOnce $next 'maintenance' $maintenance['problem']
    Write-NoteOnce $next 'repair' ('Docker repair: {0}, {1} in 6 hours' -f $repair['reason'], (Format-Count $repair['tries'] 'attempt'))
    Write-NoteOnce $next 'containers' ('Start of stopped ADD parts: {0} {1}' -f $containers['reason'], ($containers['names'] -join ' '))
    Write-NoteOnce $next 'memory' ('Memory release: {0}' -f $memory['reason'])

    # The tries are saved before anything is done, so a crash cannot lead to endless tries. The alerts
    # are not saved yet: if this run dies now, the next one still tells the owner. When nothing can be
    # saved the run ends here, or the same message would go out every minute.
    $early = ConvertTo-PlainData $state
    foreach ($part in @('repair', 'containers', 'memory')) { $early[$part] = $next[$part] }
    Save-GuardState $Paths['stateFile'] $early

    $repairStart = ''
    if ($repair['action'] -eq 'start') {
        $problem = Start-RepairTask $config['repairTaskName']
        if ($problem -eq '') {
            $repairStart = 'started'
            Write-GuardLog 'Docker is dead. The repair task was started.' 'WARN'
        }
        else {
            $repairStart = 'start_failed'
            Write-GuardLog ('Docker is dead, but the repair task could not be started: ' + $problem) 'ERROR'
        }
    }

    $news = Get-RunMessages -Plan $plan -Checks $checks -Config $config -Facts $facts -RepairStart $repairStart -Now $Now
    $next['repair']['urgentSent'] = $news['urgentSent']
    foreach ($message in $news['messages']) {
        $name = Add-OutboxMessage $Paths['outbox'] $message $Now
        Write-GuardLog ('{0}: {1} [{2}]' -f $message['kind'], $message['subject'], $name)
    }
    $line = Get-StatusLine $checks $maintenance
    if (Test-HeartbeatDue $next['heartbeatAt'] $Now) {
        $beat = New-GuardMessage 'heartbeat' 'heartbeat' 'Server guard is working' @($line)
        [void](Add-OutboxMessage $Paths['outbox'] $beat $Now)
        $next['heartbeatAt'] = Format-Iso $Now
    }
    Save-GuardState $Paths['stateFile'] $next

    if ($containers['action'] -eq 'start') {
        $outcome = Start-AddContainer $config['dockerExe'] $containers['names']
        Write-GuardLog ('Starting {0}: {1}' -f ($containers['names'] -join ', '), $outcome) 'WARN'
    }
    if ($memory['action'] -eq 'release') {
        $outcome = Clear-DockerFileCache $config['dockerExe'] $memory['container']
        Write-GuardLog ('Freeing the file cache of Docker: {0}' -f $outcome) 'WARN'
    }
    return $line
}

function Invoke-NormalRun {
    [CmdletBinding()]
    param([string]$Root)
    $paths = Get-GuardPaths $Root
    foreach ($folder in @($paths['state'], $paths['outbox'], $paths['logs'])) { [void][System.IO.Directory]::CreateDirectory($folder) }
    $script:LogFolder = $paths['logs']
    $lock = Enter-NamedLock 'Global\StateLifeServerGuard' 0
    if ($null -eq $lock) {
        Write-GuardLog 'The last run is still working, so this one ends here.'
        return
    }
    try {
        $now = [DateTimeOffset]::Now
        $settings = Read-Settings $paths['config']
        $line = 'The checks did not finish.'
        try { $line = Invoke-GuardRun $settings $paths $now }
        catch {
            Write-GuardLog ('Unexpected error: ' + (Get-ErrorText $_)) 'ERROR'
            $script:ExitCode = 1
        }
        $seconds = [math]::Round($script:RunClock.Elapsed.TotalSeconds, 1)
        $mail = @{ waiting = 0; problem = '' }
        try {
            $sender = { param($Url, $Json, $LimitMs) Send-RelayMessage $Url $Json $LimitMs }
            $mail = Send-Outbox -Folder $paths['outbox'] -RelayUrl $settings['config']['relayUrl'] -Now $now -Sender $sender
        }
        catch {
            Write-GuardLog ('Unexpected error while sending: ' + (Get-ErrorText $_)) 'ERROR'
            $script:ExitCode = 1
        }
        if ($mail['waiting'] -gt 0) { $line += ' Messages waiting: {0} ({1}).' -f $mail['waiting'], $mail['problem'] }
        Write-GuardLog ('{0} Checked in {1} s.' -f $line, $seconds)
        try { Remove-OldFiles $paths $now }
        catch { Write-GuardLog ('Old files could not be removed: ' + (Get-ErrorText $_)) 'WARN' }
    }
    finally { Exit-NamedLock $lock }
}

function Show-DryRun {
    [CmdletBinding()]
    param([string]$Root)
    $paths = Get-GuardPaths $Root
    $now = [DateTimeOffset]::Now
    $settings = Read-Settings $paths['config']
    $config = $settings['config']
    $state = Read-GuardState $paths['stateFile'] $true
    $maintenance = Read-Maintenance $paths['maintenance'] $now
    $seen = Get-AllChecks $config $paths (Get-InstallTime $paths['installed'] $true $now) $now
    $plan = Get-RunPlan -State $state -Checks $seen['checks'] -Config $config -Maintenance $maintenance -Facts $seen['facts'] -Now $now

    'Server guard dry run at {0}. Nothing is changed, sent or repaired.' -f (Format-When $now)
    ''
    '{0,-16} {1,-8} {2}' -f 'CHECK', 'RESULT', 'DETAIL'
    foreach ($check in $seen['checks']) {
        $word = 'unknown'
        if ($check['ok'] -eq $true) { $word = 'good' }
        elseif ($check['ok'] -eq $false) { $word = 'PROBLEM' }
        '{0,-16} {1,-8} {2}' -f $check['id'], $word, (Protect-LogText $check['detail'] $script:RelayUrl)
    }
    ''
    'Docker repair:        {0}' -f $plan['repair']['reason']
    'Start stopped parts:  {0}' -f $plan['containers']['reason']
    'Free Docker memory:   {0}' -f $plan['memory']['reason']
    'ADD update running:   {0}' -f $(if ($null -eq $seen['facts']['deployRunning']) { 'unknown' } elseif ($seen['facts']['deployRunning']) { 'yes' } else { 'no' })
    'Maintenance:          {0}' -f $(if ($maintenance['active']) { 'until ' + (Format-When $maintenance['until']) } else { 'no' })
    'Relay address:        {0}' -f $(if ($config['relayUrl'] -eq '') { 'NOT SET, messages wait in the outbox' } else { 'set' })
    foreach ($problem in $settings['problems']) { 'Settings:             {0}' -f $problem }
    if ($maintenance['problem'] -ne '') { 'Maintenance flag:     {0}' -f $maintenance['problem'] }
    'Finished in {0} seconds.' -f [math]::Round($script:RunClock.Elapsed.TotalSeconds, 1)
}

function Send-TestMessage {
    [CmdletBinding()]
    param([string]$Root)
    $paths = Get-GuardPaths $Root
    $settings = Read-Settings $paths['config']
    foreach ($folder in @($paths['outbox'], $paths['logs'])) { [void][System.IO.Directory]::CreateDirectory($folder) }
    $script:LogFolder = $paths['logs']
    $lock = Enter-NamedLock 'Global\StateLifeServerGuard' 120000
    if ($null -eq $lock) {
        'The guard is busy. Please try again in a minute.'
        $script:ExitCode = 1
        return
    }
    try {
        $now = [DateTimeOffset]::Now
        $text = @('This is a test. If you can read this, messages from the server guard reach you.', 'Nothing to do.')
        $name = Add-OutboxMessage $paths['outbox'] (New-GuardMessage 'test' 'test' 'Test message from the server guard' $text) $now
        $sender = { param($Url, $Json, $LimitMs) Send-RelayMessage $Url $Json $LimitMs }
        $mail = Send-Outbox -Folder $paths['outbox'] -RelayUrl $settings['config']['relayUrl'] -Now $now -Sender $sender -Only $name
        if ($mail['sent'] -eq 1) { 'The test message was sent.' }
        else {
            'The test message was not sent: {0}. It stays in the queue.' -f (Protect-LogText $mail['problem'] $script:RelayUrl)
            $script:ExitCode = 1
        }
    }
    finally { Exit-NamedLock $lock }
}

# Tests load this file with a dot in front to get the functions only.
if ($MyInvocation.InvocationName -eq '.') { return }

if ($DryRun) { Show-DryRun $Root }
elseif ($SendTest) { Send-TestMessage $Root }
else { Invoke-NormalRun $Root }
exit $script:ExitCode
