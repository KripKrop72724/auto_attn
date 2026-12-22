<#
Installs the real thing into a temporary folder, updates it, breaks an update on purpose and
removes it again. It registers real scheduled tasks (switched off), so it only runs on a
throwaway Windows machine such as a GitHub runner, never on the ADD server.
#>
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
if (-not $env:GITHUB_ACTIONS) { throw 'This test is only for a throwaway GitHub Windows runner.' }

$source = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$work = Join-Path $env:RUNNER_TEMP ('guard-install-' + [Guid]::NewGuid().ToString('N'))
$root = Join-Path $work 'ServerGuard'
$bin = Join-Path $root 'bin'
$config = Join-Path $root 'config\guard.json'
$taskNames = @('StateLife Server Guard', 'StateLife Docker Repair', 'StateLife ADD Nightly Backup')
$script:passed = 0

function Assert-True([bool]$Condition, [string]$What) {
    if (-not $Condition) { throw "FAILED: $What" }
    $script:passed++
    Write-Host "ok  $What"
}
function Assert-Fails([scriptblock]$Action, [string]$Pattern, [string]$What) {
    $message = ''
    try { & $Action } catch { $message = $_.Exception.Message }
    Assert-True ($message -match $Pattern) "$What (said: $message)"
}
function Get-Rights([string]$Path, [string]$Sid) {
    $rules = [IO.Directory]::GetAccessControl($Path).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
    $rules | Where-Object { $_.IdentityReference.Value -eq $Sid }
}
function Get-Task([string]$Name) { return Get-ScheduledTask -TaskName $Name -TaskPath '\' -ErrorAction SilentlyContinue }

$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$everyone = @('S-1-1-0', 'S-1-5-11', 'S-1-5-32-545')
$write = [Security.AccessControl.FileSystemRights]'WriteData, AppendData, Delete, ChangePermissions, TakeOwnership'
$relay = 'https://script.google.com/macros/s/TEST-only-not-a-real-address-000/exec'
[void](New-Item -ItemType Directory -Path $work)
try {
    & (Join-Path $source 'install.ps1') -Root $root -DockerUser $env:USERNAME -KeepTasksOff
    foreach ($name in @('guard.ps1', 'guard-core.ps1', 'docker-repair.ps1', 'backup.ps1', 'backup-core.ps1', 'uninstall.ps1')) {
        $same = (Get-FileHash (Join-Path $source $name)).Hash -eq (Get-FileHash (Join-Path $bin $name)).Hash
        Assert-True $same "$name is installed unchanged"
    }
    foreach ($name in $taskNames) { Assert-True ("$((Get-Task $name).State)" -eq 'Disabled') "task '$name' exists and is off" }
    Assert-True ((Get-Task $taskNames[0]).Principal.UserId -match 'SYSTEM|S-1-5-18') 'the guard runs as SYSTEM'
    Assert-True ((Get-Task $taskNames[2]).Principal.UserId -match 'SYSTEM|S-1-5-18') 'the backup runs as SYSTEM'
    $repair = (Get-Task $taskNames[1]).Principal
    Assert-True ("$($repair.LogonType)" -eq 'Interactive' -and "$($repair.RunLevel)" -eq 'Limited') 'the repair runs as the signed-in user without administrator rights'
    $repeat = @((Get-Task $taskNames[0]).Triggers | Where-Object { $_.Repetition -and $_.Repetition.Interval })[0].Repetition
    Assert-True ($repeat.Interval -eq 'PT1M' -and -not $repeat.Duration) 'the guard repeats every minute for ever'
    Assert-True (@((Get-Task $taskNames[1]).Triggers | Where-Object { $_ }).Count -eq 0) 'nothing but the guard starts the repair'

    foreach ($folder in @($bin, (Join-Path $root 'config'), (Join-Path $root 'state'), (Join-Path $root 'repair'))) {
        foreach ($sid in $everyone) { Assert-True (@(Get-Rights $folder $sid).Count -eq 0) "ordinary users have no rights on $(Split-Path $folder -Leaf) ($sid)" }
    }
    $mine = @(Get-Rights $bin $me)
    Assert-True ($mine.Count -gt 0 -and -not ($mine | Where-Object { $_.FileSystemRights -band $write })) 'the Docker user can read the scripts but not change them'
    Assert-True (@(Get-Rights (Join-Path $root 'config') $me).Count -eq 0) 'the Docker user cannot read the settings'

    $settings = [IO.File]::ReadAllText($config) | ConvertFrom-Json
    Assert-True ($settings.dockerUser -eq $env:USERNAME -and $settings.relayUrl -eq '') 'default settings are written'
    $settings.memoryWarnPercent = 77
    [IO.File]::WriteAllText($config, ($settings | ConvertTo-Json -Depth 6))
    & (Join-Path $source 'install.ps1') -Root $root -DockerUser $env:USERNAME -RelayUrl $relay -KeepTasksOff
    $settings = [IO.File]::ReadAllText($config) | ConvertFrom-Json
    Assert-True ($settings.memoryWarnPercent -eq 77 -and $settings.relayUrl -eq $relay) 'an update keeps the settings and adds the script address'
    Assert-True ($settings.backup.keepLocal -eq 7 -and @($settings.dialysis.heartbeatFiles).Count -eq 4) 'nested settings survive an update'

    $before = (Get-FileHash (Join-Path $bin 'guard.ps1')).Hash
    $broken = Join-Path $work 'broken'
    [void](New-Item -ItemType Directory -Path $broken)
    Copy-Item -Path (Join-Path $source '*.ps1') -Destination $broken
    [IO.File]::WriteAllText((Join-Path $broken 'guard.ps1'), 'param([string]$Root, [switch]$DryRun) exit 9')
    [void](Enable-ScheduledTask -TaskName $taskNames[2] -TaskPath '\')
    Assert-Fails { & (Join-Path $source 'install.ps1') -SourceDir $broken -Root $root -DockerUser $env:USERNAME } 'did not run cleanly' 'a guard that cannot start is refused'
    Assert-True ((Get-FileHash (Join-Path $bin 'guard.ps1')).Hash -eq $before) 'the previous version is back after a bad update'
    Assert-True ("$((Get-Task $taskNames[2]).State)" -ne 'Disabled') 'a task that was on is on again after a bad update'
    Assert-True ("$((Get-Task $taskNames[0]).State)" -eq 'Disabled') 'a task that was off stays off after a bad update'
    [IO.File]::WriteAllText((Join-Path $broken 'guard.ps1'), 'function {')
    Assert-Fails { & (Join-Path $source 'install.ps1') -SourceDir $broken -Root $root -DockerUser $env:USERNAME } '^guard\.ps1 line 1' 'a script that does not parse is refused'
    Assert-Fails { & (Join-Path $source 'install.ps1') -Root $root -DockerUser 'nobody-here-123' } 'no Windows user' 'an unknown Docker user is refused'
    Assert-Fails { & (Join-Path $source 'install.ps1') -Root $root -DockerUser $env:USERNAME -RelayUrl 'https://example.com/exec' } 'RelayUrl' 'a wrong script address is refused'

    & (Join-Path $bin 'maintenance.ps1') -Root $root -Minutes 30 -Reason 'test'
    $flag = [IO.File]::ReadAllText((Join-Path $root 'flags\maintenance.json')) | ConvertFrom-Json
    $left = ([DateTimeOffset]::Parse($flag.until, [Globalization.CultureInfo]::InvariantCulture) - [DateTimeOffset]::Now).TotalMinutes
    Assert-True ($left -gt 28 -and $left -le 30.1 -and $flag.reason -eq 'test') 'planned work is noted with its end time'
    & (Join-Path $bin 'maintenance.ps1') -Root $root -Off
    Assert-True (-not (Test-Path (Join-Path $root 'flags\maintenance.json'))) 'planned work can be ended early'

    Assert-Fails { & (Join-Path $source 'uninstall.ps1') -Root $broken -RemoveFiles } 'not a server guard folder' 'uninstall refuses a folder that is not the guard'
    Assert-True (Test-Path (Join-Path $broken 'guard.ps1')) 'the refused folder is untouched'
    & (Join-Path $source 'uninstall.ps1') -Root $root
    foreach ($name in $taskNames) { Assert-True ($null -eq (Get-Task $name)) "task '$name' is removed" }
    Assert-True (Test-Path $config) 'uninstall keeps the settings by default'
    & (Join-Path $source 'uninstall.ps1') -Root $root -RemoveFiles
    Assert-True (-not (Test-Path $root)) 'uninstall removes the folder when asked'
}
finally {
    foreach ($name in $taskNames) {
        if (Get-Task $name) { Unregister-ScheduledTask -TaskName $name -TaskPath '\' -Confirm:$false }
    }
}
Write-Host "$script:passed install checks passed"
# The refused guard above left its exit code behind, and GitHub would take it for ours.
exit 0
