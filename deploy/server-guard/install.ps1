<#
.SYNOPSIS
Installs or updates the server guard, the Docker repair and the nightly ADD backup.

.DESCRIPTION
Run it on the ADD server in an administrator Windows PowerShell window. Running it again
updates the scripts and keeps the settings. It never touches Docker, ADD or its data.

The new scripts are checked first and only then swapped in. If the new guard does not
start, the previous version is put back.

.EXAMPLE
.\install.ps1 -RelayUrl 'https://script.google.com/macros/s/<id>/exec'
#>
[CmdletBinding()]
param(
    [string]$SourceDir = '',
    [string]$Root = 'C:\ProgramData\StateLife\ServerGuard',
    [string]$RelayUrl = '',
    [string]$DockerUser = 'Asad.ullah',
    [string]$BackupTime = '01:30',
    [switch]$KeepTasksOff
)
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'

$GuardTask = 'StateLife Server Guard'
$RepairTask = 'StateLife Docker Repair'
$BackupTask = 'StateLife ADD Nightly Backup'
$ScriptNames = @(
    'guard-core.ps1', 'guard.ps1', 'docker-repair.ps1',
    'backup-core.ps1', 'backup.ps1', 'set-offsite-login.ps1',
    'maintenance.ps1', 'install.ps1', 'uninstall.ps1'
)
$SystemSid = 'S-1-5-18'
$AdministratorsSid = 'S-1-5-32-544'
$PowerShellExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

function Write-Step([string]$Text) { Write-Host ('{0:HH:mm:ss}  {1}' -f (Get-Date), $Text) }

function Assert-Administrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Run this in an administrator PowerShell window.'
    }
}

function Get-UserSid([string]$Name) {
    $account = New-Object Security.Principal.NTAccount($env:COMPUTERNAME, $Name)
    try { return $account.Translate([Security.Principal.SecurityIdentifier]).Value }
    catch { throw "There is no Windows user '$Name' on this server." }
}

# Replaces the whole access list, so a right that somebody added by hand does not survive.
# $VisitorSid may see the names in this one folder, but nothing below it.
function Set-FolderRights([string]$Path, [hashtable]$Rights, [string]$VisitorSid = '') {
    if (-not (Test-Path -LiteralPath $Path)) { [void](New-Item -ItemType Directory -Path $Path) }
    $inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    $none = [Security.AccessControl.PropagationFlags]::None
    $allow = [Security.AccessControl.AccessControlType]::Allow
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    $acl.SetOwner((New-Object Security.Principal.SecurityIdentifier($AdministratorsSid)))
    foreach ($sid in $Rights.Keys) {
        $who = New-Object Security.Principal.SecurityIdentifier($sid)
        $what = [Security.AccessControl.FileSystemRights]$Rights[$sid]
        $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($who, $what, $inherit, $none, $allow)))
    }
    if ($VisitorSid) {
        $who = New-Object Security.Principal.SecurityIdentifier($VisitorSid)
        $what = [Security.AccessControl.FileSystemRights]::ReadAndExecute
        $here = [Security.AccessControl.InheritanceFlags]::None
        $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($who, $what, $here, $none, $allow)))
    }
    [IO.Directory]::SetAccessControl($Path, $acl)
}

function Assert-ScriptParses([string]$Path) {
    $tokens = $null
    $problems = $null
    [void][Management.Automation.Language.Parser]::ParseFile($Path, [ref]$tokens, [ref]$problems)
    if (@($problems).Count -gt 0) {
        $first = @($problems)[0]
        throw ('{0} line {1}: {2}' -f (Split-Path $Path -Leaf), $first.Extent.StartLineNumber, $first.Message)
    }
}

function Write-TextAtomically([string]$Path, [string]$Text) {
    $temporary = '{0}.{1}.tmp' -f $Path, [Guid]::NewGuid().ToString('N')
    [IO.File]::WriteAllText($temporary, $Text, (New-Object Text.UTF8Encoding($false)))
    if (Test-Path -LiteralPath $Path) { [IO.File]::Replace($temporary, $Path, [NullString]::Value) }
    else { [IO.File]::Move($temporary, $Path) }
}

function Set-JsonProperty([object]$Object, [string]$Name, [object]$Value) {
    if ($Object.PSObject.Properties[$Name]) { $Object.$Name = $Value }
    else { $Object | Add-Member -MemberType NoteProperty -Name $Name -Value $Value }
}

function New-DefaultConfig {
    return [pscustomobject]@{
        relayUrl             = ''
        dockerExe            = 'C:\Program Files\Docker\Docker\resources\bin\docker.exe'
        composeProject       = 'attendance-device-dashboard'
        apiHealthUrl         = 'http://127.0.0.1:8096/health/ready'
        webHealthUrl         = 'http://127.0.0.1:8095/health/ui'
        boxStatusUrl         = 'http://127.0.0.1:8095/api/public/v1/status'
        boxMinPercent        = 15
        dockerUser           = 'Asad.ullah'
        repairTaskName       = $RepairTask
        autoRepair           = $true
        memoryWarnPercent    = 80
        memoryReleasePercent = 86
        memoryCriticalPercent = 90
        diskWarnGB           = [pscustomobject]@{ 'C:' = 120; 'I:' = 100 }
        dialysis             = [pscustomobject]@{
            taskName        = 'Dialysis harness live'
            stateDir        = 'C:\Users\Asad.ullah\Desktop\dialysis_harness\state'
            heartbeatFiles  = @('run.log', 'live.out', 'report.csv', 'results.jsonl')
            maxQuietMinutes = 45
        }
        backup               = [pscustomobject]@{
            localDir              = 'C:\ProgramData\StateLife\AttendanceDeviceDashboard\backups\nightly'
            keepLocal             = 7
            keepOffsite           = 14
            maxAgeHours           = 27
            maxOffsiteAgeHours    = 51
            offsiteDir            = ''
            offsiteCredentialFile = ''
        }
    }
}

function Update-Config([string]$Path) {
    $config = $null
    if (Test-Path -LiteralPath $Path) {
        try { $config = [IO.File]::ReadAllText($Path) | ConvertFrom-Json }
        catch {
            $aside = '{0}.broken-{1:yyyyMMddHHmmss}' -f $Path, (Get-Date)
            [IO.File]::Move($Path, $aside)
            Write-Warning "guard.json could not be read. It was kept as $(Split-Path $aside -Leaf) and a new one was written."
            Write-Warning 'The second copy of the backup is off now. Switch it on again: set-offsite-login.ps1 -OffsiteDir <shared folder> -UseStoredLogin'
        }
    }
    if ($null -eq $config) { $config = New-DefaultConfig }
    Set-JsonProperty $config 'dockerUser' $DockerUser
    if ($RelayUrl) { Set-JsonProperty $config 'relayUrl' $RelayUrl }
    Write-TextAtomically $Path (($config | ConvertTo-Json -Depth 6) + "`r`n")
    $relay = $config.PSObject.Properties['relayUrl']
    return [bool]($relay -and $relay.Value)
}

function Get-OurTask([string]$Name) {
    return Get-ScheduledTask -TaskName $Name -TaskPath '\' -ErrorAction SilentlyContinue
}

# Stops new runs and lets a running one end by itself. Nothing is killed.
function Suspend-Tasks([System.Collections.ArrayList]$Paused) {
    foreach ($name in @($BackupTask, $RepairTask)) {
        $task = Get-OurTask $name
        if ($task -and "$($task.State)" -eq 'Running') { throw "'$name' is running right now. Try again when it has finished." }
    }
    foreach ($name in @($GuardTask, $RepairTask, $BackupTask)) {
        $task = Get-OurTask $name
        if ($task -and "$($task.State)" -ne 'Disabled') {
            [void](Disable-ScheduledTask -TaskName $name -TaskPath '\')
            [void]$Paused.Add($name)
        }
    }
    $deadline = (Get-Date).AddMinutes(4)
    while ($true) {
        $task = Get-OurTask $GuardTask
        if (-not $task -or "$($task.State)" -ne 'Running') { return }
        if ((Get-Date) -gt $deadline) { throw 'The guard did not finish its current run within 4 minutes.' }
        Start-Sleep -Seconds 2
    }
}

function Resume-Tasks([System.Collections.ArrayList]$Paused) {
    foreach ($name in $Paused) {
        if (Get-OurTask $name) { [void](Enable-ScheduledTask -TaskName $name -TaskPath '\') }
    }
}

function New-ScriptAction([string]$ScriptPath) {
    $arguments = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "{0}" -Root "{1}"' -f $ScriptPath, $Root
    return New-ScheduledTaskAction -Execute $PowerShellExe -Argument $arguments -WorkingDirectory (Join-Path $env:SystemRoot 'System32')
}

function Register-Tasks([string]$BinDir, [datetime]$BackupAt) {
    $system = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    $person = New-ScheduledTaskPrincipal -UserId "$env:COMPUTERNAME\$DockerUser" -LogonType Interactive -RunLevel Limited
    $common = @{ MultipleInstances = 'IgnoreNew'; AllowStartIfOnBatteries = $true; DontStopIfGoingOnBatteries = $true; DontStopOnIdleEnd = $true }

    # No repetition duration means "for ever" on Windows Server 2016 and newer.
    $everyMinute = New-ScheduledTaskTrigger -Once -At ((Get-Date).Date) -RepetitionInterval (New-TimeSpan -Minutes 1)
    $atStartup = New-ScheduledTaskTrigger -AtStartup
    [void](Register-ScheduledTask -Force -TaskName $GuardTask -TaskPath '\' -Principal $system `
        -Action (New-ScriptAction (Join-Path $BinDir 'guard.ps1')) -Trigger @($everyMinute, $atStartup) `
        -Settings (New-ScheduledTaskSettingsSet @common -StartWhenAvailable -Priority 4 -ExecutionTimeLimit (New-TimeSpan -Minutes 5)) `
        -Description 'Checks ADD, Docker, memory, disks, the dialysis job and the nightly backup every minute. Source: auto_attn deploy/server-guard.')

    # No trigger: only the guard starts it, and only when Docker is dead.
    [void](Register-ScheduledTask -Force -TaskName $RepairTask -TaskPath '\' -Principal $person `
        -Action (New-ScriptAction (Join-Path $BinDir 'docker-repair.ps1')) `
        -Settings (New-ScheduledTaskSettingsSet @common -Priority 4 -ExecutionTimeLimit (New-TimeSpan -Minutes 25)) `
        -Description 'Starts Docker Desktop again after a crash. Started by the server guard only.')

    [void](Register-ScheduledTask -Force -TaskName $BackupTask -TaskPath '\' -Principal $system `
        -Action (New-ScriptAction (Join-Path $BinDir 'backup.ps1')) -Trigger (New-ScheduledTaskTrigger -Daily -At $BackupAt) `
        -Settings (New-ScheduledTaskSettingsSet @common -StartWhenAvailable -Priority 6 -ExecutionTimeLimit (New-TimeSpan -Hours 8)) `
        -Description 'Backs up the ADD database, proves the copy by restoring it into a throwaway database, and copies it to the second machine.')
}

# Runs the guard once in look-only mode in a fresh Windows PowerShell, as the task will.
function Test-NewGuard([string]$BinDir) {
    $output = & $PowerShellExe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $BinDir 'guard.ps1') -Root $Root -DryRun
    $code = $LASTEXITCODE
    $output | ForEach-Object { Write-Host "    $_" }
    return ($code -eq 0)
}

Assert-Administrator
if (-not $SourceDir) { $SourceDir = Split-Path -Parent $MyInvocation.MyCommand.Path }
$SourceDir = (Resolve-Path -LiteralPath $SourceDir).ProviderPath
$Root = [IO.Path]::GetFullPath($Root).TrimEnd('\')
if ($Root.Length -lt 8) { throw 'The folder for the guard is too close to the drive root.' }
if ($RelayUrl -and $RelayUrl -notmatch '^https://script\.google\.com/macros/s/[A-Za-z0-9_-]{20,}/exec$') {
    throw 'RelayUrl must be the /exec address of the Google script.'
}
$backupAt = [datetime]::MinValue
if (-not [datetime]::TryParseExact($BackupTime, 'HH:mm', [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::None, [ref]$backupAt)) {
    throw 'BackupTime must look like 01:30.'
}
$userSid = Get-UserSid $DockerUser

Write-Step 'Checking the new scripts'
foreach ($name in $ScriptNames) {
    $file = Join-Path $SourceDir $name
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing file: $name" }
    Assert-ScriptParses $file
}

Write-Step 'Preparing the folders'
$full = 'FullControl'
$private = @{ $SystemSid = $full; $AdministratorsSid = $full }
$readable = @{ $SystemSid = $full; $AdministratorsSid = $full; $userSid = 'ReadAndExecute' }
$writable = @{ $SystemSid = $full; $AdministratorsSid = $full; $userSid = 'Modify' }
Set-FolderRights $Root $private $userSid
foreach ($name in @('config', 'state', 'outbox', 'logs', 'flags')) { Set-FolderRights (Join-Path $Root $name) $private }
Set-FolderRights (Join-Path $Root 'repair') $writable

$bin = Join-Path $Root 'bin'
$new = Join-Path $Root 'bin.new'
$previous = Join-Path $Root 'bin.previous'
if (Test-Path -LiteralPath $new) { Remove-Item -LiteralPath $new -Recurse -Force }
Set-FolderRights $new $readable
foreach ($name in $ScriptNames) {
    $from = Join-Path $SourceDir $name
    $to = Join-Path $new $name
    Copy-Item -LiteralPath $from -Destination $to
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $from).Hash -ne (Get-FileHash -Algorithm SHA256 -LiteralPath $to).Hash) { throw "$name was not copied correctly." }
}

$installed = $false
$swapped = $false
$hadBin = Test-Path -LiteralPath $bin
$paused = New-Object System.Collections.ArrayList
try {
    Write-Step 'Pausing the guard for the update'
    Suspend-Tasks $paused
    $relayReady = Update-Config (Join-Path $Root 'config\guard.json')

    if ($hadBin) {
        if (Test-Path -LiteralPath $previous) { Remove-Item -LiteralPath $previous -Recurse -Force }
        [IO.Directory]::Move($bin, $previous)
    }
    $swapped = $true
    [IO.Directory]::Move($new, $bin)

    Write-Step 'Trying the new guard (look only, nothing is changed or sent)'
    if (-not (Test-NewGuard $bin)) { throw 'The new guard did not run cleanly.' }

    Write-Step 'Registering the scheduled tasks'
    Register-Tasks $bin $backupAt
    if ($KeepTasksOff) {
        foreach ($name in @($GuardTask, $RepairTask, $BackupTask)) { [void](Disable-ScheduledTask -TaskName $name -TaskPath '\') }
    }
    $installed = $true
}
finally {
    if (-not $installed) {
        Write-Warning 'The update did not finish. Putting the previous version back.'
        if ($swapped -and $hadBin -and (Test-Path -LiteralPath $previous)) {
            if (Test-Path -LiteralPath $bin) { Remove-Item -LiteralPath $bin -Recurse -Force }
            [IO.Directory]::Move($previous, $bin)
        }
        Resume-Tasks $paused
    }
}

Write-Step 'Installed'
foreach ($name in @($GuardTask, $RepairTask, $BackupTask)) {
    $task = Get-OurTask $name
    $info = $task | Get-ScheduledTaskInfo
    Write-Host ('    {0,-30} {1,-9} next run {2}' -f $name, $task.State, $(if ($info.NextRunTime) { '{0:dd MMM HH:mm}' -f $info.NextRunTime } else { 'when needed' }))
}
if (-not $relayReady) { Write-Warning 'No Google script address is set yet, so alerts wait in the outbox. Run install.ps1 again with -RelayUrl.' }
