<#
.SYNOPSIS
Starts Docker Desktop again after a crash.

.DESCRIPTION
Runs as the signed-in Docker user, not as administrator, from the scheduled task "StateLife Docker
Repair". Only the server guard starts that task.

It first makes sure that Docker is really dead. Then it closes Docker's own programs in this Windows
session, ends Docker's own Linux system and starts Docker Desktop. All containers start by
themselves after that. Docker's data, other users and other programs are never touched. Other
Linux systems of this user keep running.

The result goes to repair\repair-result.json. The guard reads it as untrusted data.
#>
[CmdletBinding()]
param(
    [string]$Root = 'C:\ProgramData\StateLife\ServerGuard'
)
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
. (Join-Path $PSScriptRoot 'guard-core.ps1')

$script:DesktopExe = 'C:\Program Files\Docker\Docker\Docker Desktop.exe'
$script:WslExe = [System.IO.Path]::Combine([Environment]::SystemDirectory, 'wsl.exe')
$script:Folder = Join-Path $Root 'repair'
$script:StartedAt = Format-Iso ([DateTimeOffset]::Now)
$script:Steps = New-Object System.Collections.ArrayList
$script:Config = Get-DefaultConfig

function Write-Step {
    [CmdletBinding()]
    param([string]$Text)
    $culture = [System.Globalization.CultureInfo]::InvariantCulture
    $now = [DateTimeOffset]::Now
    $line = '{0} {1}' -f $now.ToString('HH:mm:ss', $culture), (ConvertTo-SafeText $Text 400)
    [void]$script:Steps.Add($line)
    Write-Host $line
    try {
        $path = Join-Path $script:Folder ('repair-{0}.log' -f $now.ToString('yyyy-MM-dd', $culture))
        [System.IO.File]::AppendAllText($path, $line + "`r`n")
    }
    catch { Write-Host 'The log could not be written.' }
}

function Save-Result {
    # outcome: running, not_needed, repaired, engine_failed, api_failed or error.
    [CmdletBinding()]
    param([string]$Outcome, [string]$Message)
    Write-Step $Message
    $finished = ''
    if ($Outcome -ne 'running') { $finished = Format-Iso ([DateTimeOffset]::Now) }
    $data = [ordered]@{
        startedAt  = $script:StartedAt
        finishedAt = $finished
        outcome    = $Outcome
        message    = (ConvertTo-SafeText $Message 400)
        steps      = $script:Steps.ToArray()
    }
    # A result that cannot be written must not stop the repair itself.
    try { Save-TextFile (Join-Path $script:Folder 'repair-result.json') (ConvertTo-Json -InputObject $data -Depth 4) }
    catch { Write-Step ('The result could not be written: {0}' -f $_.Exception.GetBaseException().Message) }
}

function Get-EngineState {
    # $true: Docker answers. $false: it does not. $null: docker.exe itself did not start.
    $run = Invoke-NativeCommand $script:Config['dockerExe'] 'version --format "{{.Server.Version}}"' 20000
    return (Get-DockerCheck $run 20)['ok']
}

function Test-AddPort {
    # Does anybody listen on the port of ADD?
    $address = [uri]$script:Config['apiHealthUrl']
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $task = $client.ConnectAsync($address.Host, $address.Port)
        return ($task.Wait(3000) -and $client.Connected)
    }
    catch { return $false }
    finally { $client.Close() }
}

function Test-AddAnswer {
    $answer = Complete-HttpCheck (Start-HttpCheck $script:Config['apiHealthUrl'] 5000) 5000
    return ($answer['status'] -eq 200)
}

function Test-DockerUpdate {
    # During an update Docker is off on purpose. Starting it then could break the installation.
    return (@(Get-Process | Where-Object { $_.ProcessName -like 'Docker Desktop Installer*' }).Count -gt 0)
}

function Wait-Until {
    # Repeats the question every 5 seconds until the answer is yes or the time is over.
    [CmdletBinding()]
    param([scriptblock]$Question, [int]$Seconds)
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    while ($clock.Elapsed.TotalSeconds -lt $Seconds) {
        if ((& $Question) -eq $true) { return $true }
        Start-Sleep -Seconds 5
    }
    return $false
}

function Get-DockerProcess {
    # Docker's own programs in this Windows session, and only in this one.
    $session = (Get-Process -Id $PID).SessionId
    $all = @(foreach ($process in @(Get-Process)) {
        @{ id = $process.Id; name = $process.ProcessName; session = $process.SessionId }
    })
    Select-DockerProcess -Processes $all -SessionId $session
}

function Get-DesktopStart {
    # When Docker Desktop was started in this session, $null when it is not there.
    $oldest = $null
    foreach ($item in @(Get-DockerProcess)) {
        if ($item['name'] -ne 'Docker Desktop') { continue }
        try { $start = [DateTimeOffset]((Get-Process -Id $item['id']).StartTime) }
        catch { continue }
        if (($null -eq $oldest) -or ($start.UtcTicks -lt $oldest.UtcTicks)) { $oldest = $start }
    }
    return $oldest
}

function Stop-DockerProcess {
    for ($round = 1; $round -le 3; $round++) {
        $found = @(Get-DockerProcess)
        if ($found.Count -eq 0) { return }
        foreach ($item in $found) {
            Write-Step ('Closing {0} ({1})' -f $item['name'], $item['id'])
            Stop-Process -Id $item['id'] -Force -ErrorAction SilentlyContinue
        }
        Start-Sleep -Seconds 3
    }
}

function Start-LinuxHold {
    # A Linux system goes to sleep, with all its services, soon after the last Windows program lets
    # go of it, and often Docker Desktop is that last one. So each of them gets a small program that
    # does nothing for a day. Docker Desktop holds them again long before that, unless this repair
    # fails, perhaps at night.
    try {
        $run = Invoke-NativeCommand $script:WslExe '--list --running --quiet' 20000
        if ($run['exitCode'] -ne 0) { Write-Step 'No other Linux system is running, or Windows did not name them.' }
        foreach ($name in @(Select-OtherLinux $run['output'])) {
            Write-Step ('Keeping the Linux system {0} awake' -f $name)
            Start-Process -FilePath $script:WslExe -ArgumentList ('--distribution {0} --exec sleep 86400' -f $name) -WindowStyle Hidden
        }
        Start-Sleep -Seconds 3
    }
    catch { Write-Step ('The other Linux systems may pause for a moment: {0}' -f $_.Exception.GetBaseException().Message) }
}

function Invoke-Repair {
    # 1. Is Docker really dead?
    $first = Get-EngineState
    $second = $first
    if ($first -ne $true) {
        Start-Sleep -Seconds 10
        $second = Get-EngineState
    }
    if (-not (Test-DockerDead ($first -eq $true) ($second -eq $true) (Test-AddPort))) {
        Save-Result 'not_needed' 'Docker answers or ADD can still be reached. Nothing was changed.'
        return
    }
    if (($null -eq $first) -or ($null -eq $second)) {
        # A program that does not even start says nothing about Docker.
        Save-Result 'error' 'docker.exe could not be started, so nothing was changed.'
        return
    }

    # 2. Somebody may have started it a moment ago.
    $wait = Get-StartWaitSeconds (Get-DesktopStart) ([DateTimeOffset]::Now)
    if ($wait -gt 0) {
        Write-Step 'Docker Desktop was started a moment ago. Waiting up to 5 minutes for it.'
        if (Wait-Until { Get-EngineState } $wait) {
            Save-Result 'not_needed' 'Docker finished its own start. Nothing was changed.'
            return
        }
    }
    if (Test-DockerUpdate) {
        Save-Result 'not_needed' 'Docker Desktop is being updated right now, so nothing was changed.'
        return
    }
    if (-not [System.IO.File]::Exists($script:DesktopExe)) {
        Save-Result 'error' 'The program Docker Desktop is not on this server, so nothing was changed.'
        return
    }

    # 3. Close what is left of Docker, then start it.
    Start-LinuxHold
    Stop-DockerProcess
    Write-Step 'Ending the Linux system of Docker'
    $run = Invoke-NativeCommand $script:WslExe '--terminate docker-desktop' 60000
    if ($run['timedOut']) { Write-Step 'That did not finish in 60 seconds. Going on.' }
    Start-Sleep -Seconds 3
    Write-Step 'Starting Docker Desktop'
    Start-Process -FilePath $script:DesktopExe

    if (-not (Wait-Until { Get-EngineState } 300)) {
        Save-Result 'engine_failed' 'Docker did not answer within 5 minutes after its start.'
        return
    }
    Write-Step 'Docker answers. Waiting up to 5 minutes for ADD.'
    if (-not (Wait-Until { Test-AddAnswer } 300)) {
        Save-Result 'api_failed' 'Docker runs again, but ADD did not answer within 5 minutes.'
        return
    }
    Save-Result 'repaired' 'Docker runs again and ADD answers.'
}

function Remove-OldRepairLog {
    $names = @(foreach ($path in [System.IO.Directory]::GetFiles($script:Folder, 'repair-*.log')) { [System.IO.Path]::GetFileName($path) })
    foreach ($name in @(Get-ExpiredLogNames -Names $names -Prefix 'repair' -Now ([DateTimeOffset]::Now))) {
        [System.IO.File]::Delete((Join-Path $script:Folder $name))
    }
}

# Tests load this file with a dot in front to get the functions only.
if ($MyInvocation.InvocationName -eq '.') { return }

$lock = Enter-NamedLock 'Global\StateLifeDockerRepair' 0
if ($null -eq $lock) {
    Write-Host 'Another repair is still working, so this one ends here.'
    exit 0
}
$exitCode = 0
try {
    # This user may not be allowed to read the settings of the guard. The built-in ones do then.
    $file = Read-TextFile (Join-Path (Join-Path $Root 'config') 'guard.json') 262144
    if ($file['status'] -eq 'ok') { $script:Config = (Merge-GuardConfig (ConvertFrom-JsonText $file['text']))['config'] }
    Save-Result 'running' 'Checking if Docker is really dead'
    Invoke-Repair
    try { Remove-OldRepairLog } catch { Write-Step 'An old log could not be deleted.' }
}
catch {
    $exitCode = 1
    $text = 'The repair stopped with an error: {0}' -f $_.Exception.GetBaseException().Message
    try { Save-Result 'error' $text } catch { Write-Host $text }
}
finally { Exit-NamedLock $lock }
exit $exitCode
