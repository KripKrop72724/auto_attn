<#
.SYNOPSIS
Checks the decisions, messages, queue and saved state of the server guard.

.DESCRIPTION
Needs no Docker, no internet and no administrator rights, and changes nothing outside a temporary
folder. Works in Windows PowerShell 5.1 and in PowerShell 7. Ends with exit code 1 when a check fails.

.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File .\test-guard.ps1
#>
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'

$script:Source = Split-Path -Parent $PSScriptRoot
. (Join-Path $script:Source 'guard.ps1')

$script:Passed = 0
$script:Failed = New-Object System.Collections.ArrayList
$script:Start = ConvertTo-Time '2026-12-22T10:00:00+05:00'
$script:Down = @{ docker_engine = $false; add_api = $false; add_web = $false }

function Assert-Equal {
    param($Expected, $Actual, [string]$What)
    if (($null -eq $Expected) -and ($null -eq $Actual)) { $script:Passed = $script:Passed + 1; return }
    if (($null -ne $Actual) -and ($null -ne $Expected) -and ($Actual -ceq $Expected)) { $script:Passed = $script:Passed + 1; return }
    [void]$script:Failed.Add(('{0}: expected "{1}", got "{2}"' -f $What, $Expected, $Actual))
}

function Assert-True {
    param($Condition, [string]$What)
    Assert-Equal $true ($Condition -eq $true) $What
}

function Assert-Match {
    param([string]$Pattern, [string]$Text, [string]$What)
    if ($Text -match $Pattern) { $script:Passed = $script:Passed + 1; return }
    [void]$script:Failed.Add(('{0}: "{1}" is not in "{2}"' -f $What, $Pattern, $Text))
}

function Test-Case {
    param([string]$Name, [scriptblock]$Body)
    $before = $script:Failed.Count
    try { & $Body }
    catch { [void]$script:Failed.Add(('{0}: {1} (line {2})' -f $Name, $_.Exception.Message, $_.InvocationInfo.ScriptLineNumber)) }
    if ($script:Failed.Count -eq $before) { Write-Host ('ok    {0}' -f $Name) }
    else { Write-Host ('FAIL  {0}' -f $Name) }
}

# ---------------------------------------------------------------- a small world with its own clock

function New-TestContainer {
    param([string]$Service, [string]$State = 'running', [string]$Status = 'Up 3 hours (healthy)')
    return @{ name = ('attendance-device-dashboard-{0}-1' -f $Service); state = $State; status = $Status; service = $Service }
}

function New-TestBoxAnswer {
    # What ADD answers when some boxes are connected, some are not, and some have a broken machine.
    param([int]$Connected, [int]$Away, [int]$Broken = 0)
    $rows = @()
    for ($i = 0; $i -lt $Connected; $i++) { $rows += '{"code":"A","status":"online","reason_code":null}' }
    for ($i = 0; $i -lt $Away; $i++) { $rows += '{"code":"B","status":"offline","reason_code":"no_internet"}' }
    for ($i = 0; $i -lt $Broken; $i++) { $rows += '{"code":"C","status":"offline","reason_code":"machine_not_responding"}' }
    return @{ status = 200; problem = ''; text = ('{{"total":{0},"devices":[{1}]}}' -f $rows.Count, ($rows -join ',')) }
}

function New-TestWorld {
    return @{
        state       = (New-GuardState)
        now         = $script:Start
        config      = (Get-DefaultConfig)
        maintenance = (Get-MaintenanceState $null $script:Start)
        facts       = @{
            uptimeMinutes = 5000; deployRunning = $false; repairRunning = $false
            repairResult = @{ outcome = ''; finishedAt = '' }
        }
        containers  = @(
            (New-TestContainer 'add-api'), (New-TestContainer 'postgres'), (New-TestContainer 'redis'),
            (New-TestContainer 'add-provisioner'), (New-TestContainer 'add-web'), (New-TestContainer 'add-watchdog')
        )
        percent     = 55
        startWorks  = $true
        plan        = $null
        messages    = (New-Object System.Collections.ArrayList)
        repairs     = (New-Object System.Collections.ArrayList)
        starts      = (New-Object System.Collections.ArrayList)
        releases    = (New-Object System.Collections.ArrayList)
    }
}

function Get-TestChecks {
    # All checks are good, except the ones in Broken: id = $false (bad) or $null (unknown).
    param([hashtable]$World, [hashtable]$Broken)
    $engine = $true
    if ($Broken.ContainsKey('docker_engine')) { $engine = $Broken['docker_engine'] }
    $list = $World['containers']
    if ($engine -ne $true) { $list = $null }
    $now = $World['now']
    $total = 340000000
    $free = $total * (100 - $World['percent']) / 100
    $checks = @(
        (New-Check 'docker_engine' $true 'version 29.1.3'),
        (New-Check 'add_api' $true 'HTTP 200'),
        (New-Check 'add_web' $true 'HTTP 200'),
        (Get-ContainerCheck $list 'Docker does not answer'),
        (Get-BoxCheck (New-TestBoxAnswer 42 17 13) 25)
    )
    $checks += @(Get-MemoryChecks $total $free 80 90)
    $checks += @(
        (Get-DiskCheck 'C:' (526 * 1GB) 120),
        (Get-DiskCheck 'I:' (704 * 1GB) 100),
        (Get-TaskCheck 'running'),
        (Get-QuietCheck $now.AddMinutes(-2) 45 $now),
        (Get-BackupCheck -Status @{ lastSuccess = (Format-Iso $now.AddHours(-9)) } -Unreadable $false -InstalledAt $script:Start -MaxAgeHours 27 -Now $now),
        (Get-BackupCheck -Status @{ lastOffsite = (Format-Iso $now.AddHours(-8)) } -Unreadable $false -InstalledAt $script:Start -MaxAgeHours 51 -Now $now -Id 'backup_offsite'),
        (New-Check 'user_session' $true 'Asad.ullah is signed in')
    )
    foreach ($check in $checks) {
        if ($Broken.ContainsKey($check['id'])) { $check['ok'] = $Broken[$check['id']] }
        $check
    }
}

function Step-World {
    # Runs of the guard, one after the other, the same way Invoke-GuardRun does it.
    param([hashtable]$World, [hashtable]$Broken = @{}, [int]$Times = 1, [int]$Minutes = 1)
    for ($i = 0; $i -lt $Times; $i++) {
        $now = $World['now'].AddMinutes($Minutes)
        $World['now'] = $now
        $minute = [int](Get-MinutesBetween $script:Start $now)
        $checks = @(Get-TestChecks $World $Broken)
        $plan = Get-RunPlan -State $World['state'] -Checks $checks -Config $World['config'] -Maintenance $World['maintenance'] -Facts $World['facts'] -Now $now
        $start = ''
        if ($plan['repair']['action'] -eq 'start') {
            [void]$World['repairs'].Add($minute)
            $start = 'started'
            if (-not $World['startWorks']) { $start = 'start_failed' }
        }
        if ($plan['containers']['action'] -eq 'start') { [void]$World['starts'].Add(('{0}: {1}' -f $minute, ($plan['containers']['names'] -join ' '))) }
        if ($plan['memory']['action'] -eq 'release') { [void]$World['releases'].Add($minute) }
        $news = Get-RunMessages -Plan $plan -Checks $checks -Config $World['config'] -Facts $World['facts'] -RepairStart $start -Now $now
        $plan['state']['repair']['urgentSent'] = $news['urgentSent']
        foreach ($message in $news['messages']) {
            $message['minute'] = $minute
            [void]$World['messages'].Add($message)
        }
        $World['state'] = $plan['state']
        $World['plan'] = $plan
    }
    # Between two runs the state is a file, so it goes through JSON as well.
    $World['state'] = ConvertTo-GuardState (ConvertFrom-JsonText (ConvertTo-Json -InputObject $World['state'] -Depth 8))
}

function Get-Told {
    # All messages so far as "minute kind id".
    param([hashtable]$World)
    return (@($World['messages'].ToArray() | ForEach-Object { '{0} {1} {2}' -f $_['minute'], $_['kind'], $_['id'] }) -join ', ')
}

function Get-Last {
    param([hashtable]$World)
    if ($World['messages'].Count -eq 0) { return '' }
    $message = $World['messages'][$World['messages'].Count - 1]
    return ($message['subject'] + "`n" + $message['body'])
}

function Get-OpeningRun {
    # After how many bad runs in a row the alert opens. 0: not within 20 runs.
    param([string]$Id)
    $world = New-TestWorld
    for ($run = 1; $run -le 20; $run++) {
        Step-World $world @{ $Id = $false }
        if ($world['messages'].Count -gt 0) { return $run }
    }
    return 0
}

function New-TestFolder {
    $path = Join-Path ([System.IO.Path]::GetTempPath()) ('guard-test-' + [guid]::NewGuid().ToString('N'))
    [void][System.IO.Directory]::CreateDirectory($path)
    return $path
}

# ---------------------------------------------------------------- when alerts open, close and repeat

Test-Case 'an alert opens after the right number of failures in a row' {
    foreach ($id in @('docker_engine', 'add_api', 'add_web', 'memory_warn', 'memory_critical', 'disk_c', 'disk_i', 'user_session')) {
        Assert-Equal 3 (Get-OpeningRun $id) ('runs until {0} opens' -f $id)
    }
    Assert-Equal 5 (Get-OpeningRun 'add_containers') 'runs until add_containers opens'
    Assert-Equal 10 (Get-OpeningRun 'dialysis_task') 'runs until dialysis_task opens'
    Assert-Equal 1 (Get-OpeningRun 'dialysis_quiet') 'runs until dialysis_quiet opens'
    Assert-Equal 1 (Get-OpeningRun 'backup_age') 'runs until backup_age opens'

    $world = New-TestWorld
    Step-World $world @{ add_api = $false } 2
    Step-World $world
    Step-World $world @{ add_api = $false } 2
    Assert-Equal '' (Get-Told $world) 'one good result starts the count again'
}

Test-Case 'an alert closes after two good results and says how long it lasted' {
    $world = New-TestWorld
    Step-World $world @{ add_api = $false } 7
    Step-World $world
    Assert-Equal '3 alert add_api' (Get-Told $world) 'one good result is not enough'
    Step-World $world @{ add_api = $false }
    Step-World $world @{} 2
    Assert-Equal '3 alert add_api, 11 recovery add_api' (Get-Told $world) 'two good results in a row close it'
    Assert-Match 'ADD is working again' (Get-Last $world) 'the good news is named'
    Assert-Match 'It lasted 9 minutes' (Get-Last $world) 'from the first failure to the first good result'
    Step-World $world @{} 5
    Assert-Equal 2 $world['messages'].Count 'the good news is told once'
}

Test-Case 'reminders come after 3 hours and then every 6 hours' {
    $world = New-TestWorld
    Step-World $world @{ add_web = $false } 3
    Step-World $world @{ add_web = $false } 32 30
    Assert-Equal '3 alert add_web, 183 alert add_web, 543 alert add_web, 903 alert add_web' (Get-Told $world) 'times of the reminders'
    Assert-Match '^Reminder: The ADD web page does not open' (Get-Last $world) 'a reminder says that it is one'
    Assert-Match 'It started 15 hours 2 minutes ago' (Get-Last $world) 'a reminder says since when'
}

Test-Case 'unknown results neither open nor close an alert' {
    $world = New-TestWorld
    Step-World $world @{ add_api = $null } 30
    Assert-Equal '' (Get-Told $world) 'unknown alone opens nothing'
    Step-World $world @{ add_api = $false } 2
    Step-World $world @{ add_api = $null } 4
    Assert-Equal '' (Get-Told $world) 'unknown is not counted as a failure'
    Step-World $world @{ add_api = $false }
    Assert-Equal '37 alert add_api' (Get-Told $world) 'and does not start the count again'
    Step-World $world @{ add_api = $null } 5
    Step-World $world
    Step-World $world @{ add_api = $null } 3
    Assert-Equal 1 $world['messages'].Count 'unknown closes nothing'
    Step-World $world
    Assert-Equal '37 alert add_api, 47 recovery add_api' (Get-Told $world) 'the second good result closes it'
}

# ---------------------------------------------------------------- Docker crash

Test-Case 'a Docker crash gives one message, one repair and one good message' {
    $world = New-TestWorld
    Step-World $world @{} 3
    Step-World $world $script:Down 2
    Assert-Equal '' (Get-Told $world) 'nothing is told before the third failure'
    Step-World $world $script:Down 2
    Assert-Equal '6 alert docker_engine' (Get-Told $world) 'one message for Docker, ADD and the web page'
    Assert-Equal '6' ($world['repairs'].ToArray() -join ',') 'the repair starts with the message'
    Assert-Match 'ADD is down, the automatic repair has started' (Get-Last $world) 'the message says both'
    Assert-Match 'What you need to do: Nothing for now' (Get-Last $world) 'the owner need not do anything'
    Step-World $world @{} 2
    Assert-Equal '6 alert docker_engine, 9 recovery docker_engine' (Get-Told $world) 'one good message'
    Assert-Match 'ADD is working again' (Get-Last $world) 'ADD works again'
    Assert-Match 'The automatic repair started Docker again' (Get-Last $world) 'and why'
    Assert-Match 'It lasted 4 minutes' (Get-Last $world) 'and how long it was down'
    Step-World $world @{} 30
    Assert-Equal 2 $world['messages'].Count 'nothing more is told'
}

Test-Case 'ADD gets time to start after Docker is back' {
    $world = New-TestWorld
    Step-World $world $script:Down 6
    Step-World $world @{ add_api = $false; add_web = $false } 3
    Assert-Equal '3 alert docker_engine, 8 recovery docker_engine' (Get-Told $world) 'no second alarm while ADD starts'
    Assert-Match 'ADD does not answer yet' (Get-Last $world) 'the good news does not claim too much'
    Step-World $world @{ add_api = $false } 5
    Assert-Equal '3 alert docker_engine, 8 recovery docker_engine, 10 alert add_api' (Get-Told $world) 'ADD that stays down gets its own alert'
}

Test-Case 'nobody signed in: the one message asks to sign in and nothing is repaired' {
    $world = New-TestWorld
    $out = @{ docker_engine = $false; add_api = $false; add_web = $false; user_session = $false }
    Step-World $world $out 9
    Assert-Equal '3 alert docker_engine' (Get-Told $world) 'one message, also for the missing sign-in'
    Assert-Equal 0 $world['repairs'].Count 'no repair without a signed-in user'
    Assert-Match 'please sign in to the server as Asad\.ullah' (Get-Last $world) 'it says what to do'
    Assert-True ((Get-Last $world) -notmatch 'repair has started') 'it does not claim a repair'
    Step-World $world $script:Down 1
    Assert-Equal '10' ($world['repairs'].ToArray() -join ',') 'after the sign-in the repair may start'
}

Test-Case 'Docker does not answer but ADD still works' {
    $world = New-TestWorld
    Step-World $world @{ docker_engine = $false } 8
    Assert-Equal '3 alert docker_engine' (Get-Told $world) 'one message'
    Assert-Match 'ADD still works' (Get-Last $world) 'it says that ADD works'
    Assert-Equal 0 $world['repairs'].Count 'a working ADD is never interrupted'
    Step-World $world $script:Down 5
    Assert-Equal '3 alert docker_engine, 11 alert docker_engine' (Get-Told $world) 'a new message when ADD stops too'
    Assert-Equal '11' ($world['repairs'].ToArray() -join ',') 'and only then a repair'
    Assert-Match 'ADD is down' (Get-Last $world) 'the new message says that ADD is down'
    Assert-Match 'has been down since 10:09 ' (Get-Last $world) 'and since when ADD is down, not Docker'
    Step-World $world @{} 2
    Assert-Match 'It lasted 5 minutes, ' (Get-Last $world) 'the good news does not make it longer than it was'
}

Test-Case 'a flapping Docker cannot hide that ADD is down' {
    $world = New-TestWorld
    for ($i = 0; $i -lt 4; $i++) {
        Step-World $world $script:Down
        Step-World $world @{ add_api = $false }
    }
    Assert-Equal '4 alert add_api' (Get-Told $world) 'ADD gets its own alert when Docker answers in between'
}

Test-Case 'a Docker that can no longer be checked hides nothing and repeats nothing' {
    $world = New-TestWorld
    Step-World $world $script:Down 2
    Step-World $world @{ docker_engine = $null; add_api = $false } 10
    Assert-Equal '3 alert add_api' (Get-Told $world) 'docker.exe cannot start any more: ADD gets its own alert'

    $world = New-TestWorld
    Step-World $world @{ add_api = $false } 3
    Step-World $world @{ docker_engine = $false; add_api = $null } 10
    Assert-Equal '3 alert add_api, 6 alert docker_engine' (Get-Told $world) 'ADD cannot be asked any more: not a message every minute'
}

Test-Case 'a reminder never claims what nobody knows' {
    $world = New-TestWorld
    Step-World $world @{ boxes_online = $false } 10
    Step-World $world @{ boxes_online = $null } 1 200
    Assert-Equal '10 alert boxes_online' (Get-Told $world) 'it waits while the result is unknown'
    Step-World $world @{ boxes_online = $false }
    Assert-Equal '10 alert boxes_online, 211 alert boxes_online' (Get-Told $world) 'and comes when it is known again'

    $world = New-TestWorld
    Step-World $world $script:Down 3
    Step-World $world @{ docker_engine = $null; add_api = $false } 1 200
    Assert-Match '^Reminder: ADD is down' (Get-Last $world) 'a docker.exe that cannot start does not stop the reminders'
    Step-World $world @{ docker_engine = $false } 1 400
    Assert-Match '^Reminder: Docker does not answer on the server, ADD still works' (Get-Last $world) 'ADD works again, so it is not called down'
    Step-World $world $script:Down 3
    Assert-Match '^ADD is down' (Get-Last $world) 'when ADD stops again after that, it is news'
    $told = $world['messages'].Count
    Step-World $world $script:Down 10
    Assert-Equal $told $world['messages'].Count 'but only once'
}

Test-Case 'an open Docker alert hides nothing that its message did not say' {
    $world = New-TestWorld
    Step-World $world $script:Down 5
    $out = @{ docker_engine = $false; add_api = $false; add_web = $false; user_session = $false }
    Step-World $world $out 30
    Assert-Equal '3 alert docker_engine, 8 alert user_session' (Get-Told $world) 'a sign-out after the Docker message is told once'
    Assert-Match 'Please sign in to the server' (Get-Last $world) 'and says what to do'

    $world = New-TestWorld
    Step-World $world @{ docker_engine = $false } 5
    Step-World $world @{ docker_engine = $false; add_web = $false } 30
    Assert-Equal '3 alert docker_engine, 8 alert add_web' (Get-Told $world) 'the web page stops although ADD still works'

    $world = New-TestWorld
    Step-World $world $script:Down 6
    Step-World $world @{ add_web = $false } 3
    Step-World $world @{} 2
    Assert-Equal '3 alert docker_engine, 8 recovery docker_engine' (Get-Told $world) 'a web page that only starts a little later is no news'

    $world = New-TestWorld
    Step-World $world @{ docker_engine = $false } 5
    Step-World $world @{ add_api = $false } 2
    Assert-True ((Get-Last $world) -notmatch 'ADD (kept|is) working') 'the good news about Docker claims nothing about ADD'
}

Test-Case 'a repair that did nothing takes no credit' {
    foreach ($outcome in @('not_needed', 'engine_failed', 'error')) {
        $world = New-TestWorld
        Step-World $world $script:Down 4
        $world['facts']['repairResult'] = @{ outcome = $outcome; finishedAt = (Format-Iso $world['now']) }
        Step-World $world @{} 2
        Assert-Match '^ADD is working again' (Get-Last $world) ('the good news comes after {0}' -f $outcome)
        Assert-True ((Get-Last $world) -notmatch 'automatic repair') ('without praise after {0}' -f $outcome)
    }
}

# ---------------------------------------------------------------- limits of the repair

Test-Case 'the repair keeps its distance, stops after three tries and calls a person' {
    $world = New-TestWorld
    Step-World $world $script:Down 60
    Assert-Equal '3,19,35' ($world['repairs'].ToArray() -join ',') 'more than 15 minutes between the tries, three at most'
    Assert-Equal '3 alert docker_engine, 51 alert docker_repair' (Get-Told $world) 'one urgent message after the third try'
    Assert-Match '^URGENT: ADD is down and a person is needed' (Get-Last $world) 'it is marked as urgent'
    Assert-Match 'repair ran 3 times' (Get-Last $world) 'it says what was tried'
    Step-World $world $script:Down 1 295
    Step-World $world $script:Down 24
    Assert-Equal '3,19,35,363,379' ($world['repairs'].ToArray() -join ',') 'new tries when the old ones are 6 hours old'
    Assert-Equal '3 alert docker_engine, 51 alert docker_repair, 355 alert docker_engine' (Get-Told $world) 'after that only the normal reminder'

    $world = New-TestWorld
    Step-World $world $script:Down 52
    Step-World $world @{} 2
    Step-World $world $script:Down 20
    Assert-Equal '3 alert docker_engine, 51 alert docker_repair, 54 recovery docker_engine, 57 alert docker_engine' (Get-Told $world) 'a new crash is told once'
    Assert-Match '^URGENT' (Get-Last $world) 'and is urgent at once, because no tries are left'
    Step-World $world @{} 2
    Step-World $world @{} 1 400
    Step-World $world $script:Down 52
    $urgent = @($world['messages'].ToArray() | Where-Object { $_['id'] -eq 'docker_repair' })
    Assert-Equal 2 $urgent.Count 'a crash on another day gets its own three tries and its own urgent message'

    $repair = @{ attempts = @(-50, -34, -18 | ForEach-Object { Format-Iso $script:Start.AddMinutes($_) }); urgentSent = $false }
    $question = @{ Alerts = @{ docker_engine = @{ fails = 60 }; add_api = @{ fails = 60 } }; Repair = $repair; AutoRepair = $true; SignedIn = $true; Maintenance = $false; UptimeMinutes = 100; TaskRunning = $false; LastResult = @{}; Now = $script:Start }
    Assert-Equal 'urgent' (Get-RepairDecision @question)['action'] 'a person is needed'
    $question['TaskRunning'] = $true
    Assert-Equal 'none' (Get-RepairDecision @question)['action'] 'not yet while the last repair still works'
    $question['TaskRunning'] = $false
    $repair['urgentSent'] = $true
    Assert-Equal 'none' (Get-RepairDecision @question)['action'] 'and only once'
}

Test-Case 'the urgent message comes early when the third repair has reported a failure' {
    $world = New-TestWorld
    Step-World $world $script:Down 36
    Assert-Equal 1 $world['messages'].Count 'the third try is still working'
    $world['facts']['repairResult'] = @{ outcome = 'engine_failed'; finishedAt = (Format-Iso $world['now']) }
    Step-World $world $script:Down 1
    Assert-Equal '3 alert docker_engine, 37 alert docker_repair' (Get-Told $world) 'no waiting for the full 15 minutes'
    Assert-Match 'Docker did not start again' (Get-Last $world) 'the result is told in plain words'
}

Test-Case 'the repair waits for its conditions' {
    $world = New-TestWorld
    $world['facts']['uptimeMinutes'] = 8
    Step-World $world $script:Down 6
    Assert-Equal 0 $world['repairs'].Count 'not within 10 minutes after Windows has started'
    $world['facts']['uptimeMinutes'] = $null
    Step-World $world $script:Down 1
    Assert-Equal 0 $world['repairs'].Count 'not when nobody knows when Windows has started'
    $world['facts']['uptimeMinutes'] = 11
    Step-World $world $script:Down 1
    Assert-Equal 1 $world['repairs'].Count 'but after that'

    $world = New-TestWorld
    $world['config']['autoRepair'] = $false
    Step-World $world $script:Down 20
    Assert-Equal 0 $world['repairs'].Count 'not when it is switched off'
    Assert-Match 'switched off' (Get-Last $world) 'and the message says so'

    $world = New-TestWorld
    Step-World $world @{ docker_engine = $false; add_api = $false; user_session = $null } 20
    Assert-Equal 0 $world['repairs'].Count 'not when the sign-in is unknown'

    $world = New-TestWorld
    Step-World $world @{ docker_engine = $null; add_api = $false } 20
    Assert-Equal 0 $world['repairs'].Count 'not when the state of Docker is unknown'
    Assert-Equal '3 alert add_api' (Get-Told $world) 'then ADD has its own alert'

    foreach ($case in @(@{ apiFirst = 0; repair = '11' }, @{ apiFirst = 3; repair = '12' })) {
        # Maintenance starts while nobody is signed in and one or both alerts are open already.
        $world = New-TestWorld
        Step-World $world @{ add_api = $false } $case['apiFirst']
        Step-World $world @{ docker_engine = $false; add_api = $false; add_web = $false; user_session = $false } 3
        $world['maintenance'] = @{ active = $true; until = (Format-Iso $script:Start.AddHours(1)); reason = 'test'; problem = '' }
        Step-World $world $script:Down 5
        Assert-Equal 0 $world['repairs'].Count 'not during maintenance, even when an alert is open already'
        $world['maintenance'] = Get-MaintenanceState $null $script:Start
        Step-World $world $script:Down 4
        Assert-Equal $case['repair'] ($world['repairs'].ToArray() -join ',') 'but after it, once Docker and ADD failed three times'
    }

    $world = New-TestWorld
    $world['startWorks'] = $false
    Step-World $world $script:Down 3
    Assert-Match 'could not be started' (Get-Last $world) 'a repair that cannot start is told'

    $world = New-TestWorld
    Step-World $world $script:Down 3
    $world['facts']['repairRunning'] = $true
    Step-World $world $script:Down 27
    Assert-Equal '3' ($world['repairs'].ToArray() -join ',') 'no second repair while the first one works'
}

Test-Case 'a wrong clock cannot block or multiply the repair' {
    $repair = @{ attempts = @('2099-01-01T00:00:00+05:00', 'nonsense', (Format-Iso $script:Start.AddHours(-7))); urgentSent = $false }
    $alerts = @{ docker_engine = @{ fails = 3 }; add_api = @{ fails = 3 } }
    $decision = Get-RepairDecision -Alerts $alerts -Repair $repair -AutoRepair $true -SignedIn $true -Maintenance $false -UptimeMinutes 100 -TaskRunning $false -LastResult @{} -Now $script:Start
    Assert-Equal 'start' $decision['action'] 'future, broken and old tries do not count'
    Assert-Equal 0 $decision['tries'] 'none of them is a try'
    $repair['attempts'] = @((Format-Iso $script:Start.AddMinutes(-15)))
    $decision = Get-RepairDecision -Alerts $alerts -Repair $repair -AutoRepair $true -SignedIn $true -Maintenance $false -UptimeMinutes 100 -TaskRunning $false -LastResult @{} -Now $script:Start
    Assert-Equal 'cooldown' $decision['reason'] 'exactly 15 minutes is not more than 15 minutes'
}

# ---------------------------------------------------------------- stopped parts of ADD and memory

Test-Case 'stopped parts of ADD are started again, but not too often' {
    $world = New-TestWorld
    $world['containers'][0]['state'] = 'exited'
    $world['containers'][1]['state'] = 'created'
    Step-World $world @{} 4
    Assert-Equal 0 $world['starts'].Count 'not before the fifth run'
    Step-World $world @{} 1
    $names = 'attendance-device-dashboard-postgres-1 attendance-device-dashboard-add-api-1'
    Assert-Equal ('5: ' + $names) $world['starts'][0] 'the database is started first'
    Assert-Equal '5 alert add_containers' (Get-Told $world) 'the owner is told once'
    Assert-Match 'add-api \(stopped\)' (Get-Last $world) 'which part it is'
    Assert-Match 'starting the stopped parts again now' (Get-Last $world) 'and what is done'
    Step-World $world @{} 60
    Assert-Equal 3 $world['starts'].Count 'three times in 6 hours at most'
    Assert-Match '^20: ' $world['starts'][1] 'once in 15 minutes at most'
    Assert-Match '^35: ' $world['starts'][2] 'once in 15 minutes at most, third time'
    Step-World $world @{} 1 300
    Assert-Equal 4 $world['starts'].Count 'again when the first try is 6 hours old'
}

Test-Case 'stopped parts are left alone during an update, during maintenance and without Docker' {
    foreach ($deploy in @($true, $null)) {
        $world = New-TestWorld
        $world['containers'][0]['state'] = 'exited'
        $world['facts']['deployRunning'] = $deploy
        Step-World $world @{} 20
        Assert-Equal 0 $world['starts'].Count 'nothing is started when an update runs or may run'
        $world['facts']['deployRunning'] = $false
        Step-World $world
        Assert-Equal 1 $world['starts'].Count 'but right after it'
    }
    $world = New-TestWorld
    $world['containers'][0]['state'] = 'exited'
    Step-World $world @{} 4
    Step-World $world @{ docker_engine = $false } 1
    Step-World $world @{} 4
    Assert-Equal 0 $world['starts'].Count 'a Docker failure starts the count again'
    $world = New-TestWorld
    $world['containers'][0]['state'] = 'restarting'
    $world['containers'][1]['status'] = 'Up 2 minutes (unhealthy)'
    Step-World $world @{} 20
    Assert-Equal 0 $world['starts'].Count 'only stopped parts are started'
    Assert-Match 'postgres \(not healthy\)' (Get-Last $world) 'an unhealthy part is a problem too'
    $decision = Get-ContainerStartDecision -Stopped @{ 'x & del' = 9 } -Starts @() -EngineOk $true -Maintenance $false -DeployRunning $false -Now $script:Start
    Assert-Equal 'none' $decision['action'] 'a strange name never reaches a command line'

    $world = New-TestWorld
    $world['containers'] += @{ name = '0a1b2c3d4e5f_attendance-device-dashboard-add-provisioner-1'; state = 'created'; status = 'Created'; service = 'add-provisioner' }
    Step-World $world @{} 20
    Assert-Equal 0 $world['starts'].Count 'a half-made copy from an update never works beside the real part'
    Assert-Equal '5 alert add_containers' (Get-Told $world) 'but the owner is told'
}

Test-Case 'the file cache of Docker is freed at high memory use, but not too often' {
    $world = New-TestWorld
    $world['percent'] = 86
    Step-World $world
    Assert-Equal 0 $world['releases'].Count 'once is not enough'
    $world['percent'] = 85
    Step-World $world
    $world['percent'] = 86
    Step-World $world
    Assert-Equal 0 $world['releases'].Count 'twice in a row is needed'
    Step-World $world @{} 62
    Assert-Equal '4,34,64' ($world['releases'].ToArray() -join ',') 'once in 30 minutes at most'
    Assert-Equal 'attendance-device-dashboard-postgres-1' $world['plan']['memory']['container'] 'with the image of the database'

    $world = New-TestWorld
    $world['percent'] = 95
    Step-World $world @{ docker_engine = $false } 10
    Assert-Equal 0 $world['releases'].Count 'not without Docker'
    $world['containers'] = @((New-TestContainer 'add-api'), (New-TestContainer 'postgres' 'exited'))
    Step-World $world @{} 4
    Assert-Equal 0 $world['releases'].Count 'not without a running database'
}

Test-Case 'memory that is almost full gives one message, not two' {
    $world = New-TestWorld
    $world['percent'] = 93
    Step-World $world @{} 5
    Assert-Equal '3 alert memory_critical' (Get-Told $world) 'the warning is a part of it'
    Assert-Match '93% used' (Get-Last $world) 'with the number'
    $world['percent'] = 84
    Step-World $world @{} 4
    Assert-Equal '3 alert memory_critical, 7 recovery memory_critical, 9 alert memory_warn' (Get-Told $world) 'then the warning is on its own'
}

# ---------------------------------------------------------------- maintenance

Test-Case 'the maintenance flag is believed only when it makes sense' {
    $now = $script:Start
    $flag = '{{"until":"{0}","reason":"Windows updates"}}'
    Assert-Equal $false (Get-MaintenanceState $null $now)['active'] 'no file'
    Assert-Equal '' (Get-MaintenanceState $null $now)['problem'] 'no file is no problem'
    $state = Get-MaintenanceState ($flag -f (Format-Iso $now.AddMinutes(30))) $now
    Assert-Equal $true $state['active'] '30 minutes from now'
    Assert-Equal 'Windows updates' $state['reason'] 'the reason is kept'
    Assert-Equal $true (Get-MaintenanceState ($flag -f (Format-Iso $now.AddHours(12))) $now)['active'] 'exactly 12 hours'
    $state = Get-MaintenanceState ($flag -f (Format-Iso $now.AddHours(12).AddMinutes(1))) $now
    Assert-Equal $false $state['active'] 'more than 12 hours is ignored'
    Assert-Match 'more than 12 hours' $state['problem'] 'and named'
    $state = Get-MaintenanceState ($flag -f (Format-Iso $now)) $now
    Assert-Equal $false $state['active'] 'it is over when the time is reached'
    Assert-Equal '' $state['problem'] 'an old flag is no problem'
    foreach ($text in @('', 'yes', '[]', '{}', '{"until":', '{"until":""}', '{"until":"tomorrow"}', '{"until":true}', '{"until":["2026-12-22T11:00:00+05:00","x"]}')) {
        $state = Get-MaintenanceState $text $now
        Assert-Equal $false $state['active'] ('a broken flag is ignored: {0}' -f $text)
        Assert-Match 'broken' $state['problem'] ('a broken flag is named: {0}' -f $text)
    }
}

Test-Case 'maintenance silences alerts and actions, not the memory of old problems' {
    $quiet = @{ active = $true; until = (Format-Iso $script:Start.AddHours(1)); reason = 'test'; problem = '' }
    $loud = Get-MaintenanceState $null $script:Start
    $world = New-TestWorld
    $world['maintenance'] = $quiet
    $world['percent'] = 95
    $world['containers'][2]['state'] = 'exited'
    Step-World $world @{ backup_age = $false; dialysis_quiet = $false } 10
    Step-World $world $script:Down 10
    Assert-Equal '' (Get-Told $world) 'no message'
    Assert-Equal 0 ($world['repairs'].Count + $world['starts'].Count + $world['releases'].Count) 'no action'
    $world['maintenance'] = $loud
    $world['percent'] = 55
    Step-World $world $script:Down 2
    Assert-Equal '' (Get-Told $world) 'after it three new failures are needed'
    Step-World $world $script:Down 1
    Assert-Equal '23 alert docker_engine' (Get-Told $world) 'then the alert opens'

    $world = New-TestWorld
    Step-World $world @{ add_api = $false } 3
    $world['maintenance'] = $quiet
    Step-World $world @{} 5
    Assert-Equal 1 $world['messages'].Count 'the good news waits during maintenance'
    $world['maintenance'] = $loud
    Step-World $world
    Assert-Equal '3 alert add_api, 9 recovery add_api' (Get-Told $world) 'and is told after it'
    Assert-Match 'It lasted 3 minutes' (Get-Last $world) 'with the true length'
}

# ---------------------------------------------------------------- broken files

Test-Case 'a broken state never stops the guard' {
    $odd = @(
        '{}', '{"alerts":5}', '{"alerts":{"add_api":7,"add_web":{"fails":"x","oks":-3,"open":"maybe"}}}',
        '{"alerts":{"docker_engine":{"fails":2,"open":true,"notifiedAt":"never"}},"repair":7,"containers":{"stopped":[1],"starts":"x"},"memory":[],"notes":3}'
    )
    foreach ($text in $odd) {
        $world = New-TestWorld
        $world['state'] = ConvertTo-GuardState (ConvertFrom-JsonText $text)
        Step-World $world $script:Down 4
        Assert-Equal 1 $world['repairs'].Count ('the guard still repairs with the state {0}' -f $text)
    }
    foreach ($text in @('', 'x', '[1,2]', '"a"', '{"alerts":')) {
        Assert-Equal $null (ConvertFrom-JsonText $text) ('no usable data in: {0}' -f $text)
    }

    $folder = New-TestFolder
    try {
        $script:LogFolder = $folder
        $path = Join-Path $folder 'guard-state.json'
        Assert-Equal 0 (Read-GuardState $path $false)['alerts'].Count 'a missing state is a fresh start'
        $world = New-TestWorld
        Step-World $world $script:Down 5
        Save-GuardState $path $world['state']
        Save-GuardState $path $world['state']
        $again = Read-GuardState $path $false
        Assert-Equal 5 $again['alerts']['docker_engine']['fails'] 'a saved state comes back'
        Assert-Equal $true $again['alerts']['docker_engine']['open'] 'with open alerts'
        Assert-Equal 1 @($again['repair']['attempts']).Count 'and with the tries'
        [System.IO.File]::WriteAllText($path, '{"alerts":{"add_api":')
        Assert-Equal 0 (Read-GuardState $path $true)['alerts'].Count 'a broken state is a fresh start'
        Assert-Equal $true ([System.IO.File]::Exists($path)) 'the dry run leaves the broken file where it is'
        Assert-Equal 0 (Read-GuardState $path $false)['alerts'].Count 'a broken state is a fresh start in a real run too'
        Assert-Equal $false ([System.IO.File]::Exists($path)) 'the broken file is moved'
        Assert-Equal 1 @([System.IO.Directory]::GetFiles($folder, '*.bad')).Count 'and kept aside'
        Assert-Equal 0 @([System.IO.Directory]::GetFiles($folder, '*.tmp')).Count 'no half-written file stays behind'
    }
    finally {
        $script:LogFolder = ''
        [System.IO.Directory]::Delete($folder, $true)
    }
}

Test-Case 'a missing or broken guard.json falls back to the built-in settings' {
    $settings = Merge-GuardConfig $null
    Assert-Equal 1 @($settings['problems']).Count 'it is named'
    Assert-Equal 'http://127.0.0.1:8096/health/ready' $settings['config']['apiHealthUrl'] 'built-in address of ADD'
    Assert-Equal 27 $settings['config']['backup']['maxAgeHours'] 'built-in age of the backup'
    Assert-Equal $true $settings['config']['autoRepair'] 'the repair is on'

    $good = '{"relayUrl":"https://script.google.com/macros/s/SECRET/exec","memoryWarnPercent":70,"autoRepair":false,"diskWarnGB":{"C:":50,"d":20},"dialysis":{"maxQuietMinutes":60,"heartbeatFiles":["a.log"]},"backup":{"maxAgeHours":30,"localDir":"x"},"other":1}'
    $settings = Merge-GuardConfig (ConvertFrom-JsonText $good)
    $config = $settings['config']
    Assert-Equal 0 @($settings['problems']).Count 'a good file has no problem'
    Assert-Equal 70 $config['memoryWarnPercent'] 'a number is taken over'
    Assert-Equal 90 $config['memoryCriticalPercent'] 'a missing number stays built-in'
    Assert-Equal $false $config['autoRepair'] 'the repair can be switched off'
    Assert-Equal 'C:,D:' (@($config['diskWarnGB'].Keys | Sort-Object) -join ',') 'the disks are taken over'
    Assert-Equal 60 $config['dialysis']['maxQuietMinutes'] 'a nested number is taken over'
    Assert-Equal 'a.log' (@($config['dialysis']['heartbeatFiles']) -join ',') 'a list with one entry works'
    Assert-Equal 'Dialysis harness live' $config['dialysis']['taskName'] 'a missing nested value stays built-in'

    $bad = '{"relayUrl":"http://example.com/SECRET","memoryWarnPercent":"lots","memoryReleasePercent":500,"autoRepair":"false","composeProject":"x\" & del","diskWarnGB":{"C:":"x"},"dialysis":5,"backup":{"maxAgeHours":-1},"dockerExe":7}'
    $settings = Merge-GuardConfig (ConvertFrom-JsonText $bad)
    $config = $settings['config']
    Assert-Equal 9 @($settings['problems']).Count 'every wrong value is named'
    Assert-True ((@($settings['problems']) -join ' ') -notmatch 'SECRET') 'without the value itself'
    Assert-Equal '' $config['relayUrl'] 'an address that is not https is not used'
    Assert-Equal 80 $config['memoryWarnPercent'] 'a word is not a number'
    Assert-Equal 86 $config['memoryReleasePercent'] 'a percentage above 100 is refused'
    Assert-Equal $true $config['autoRepair'] 'the word "false" does not count as true or false'
    Assert-Equal 'attendance-device-dashboard' $config['composeProject'] 'a dangerous name is refused'
    Assert-Equal 'C:,I:' (@($config['diskWarnGB'].Keys | Sort-Object) -join ',') 'no valid disk means the built-in ones'
}

Test-Case 'the settings for the boxes and for the second copy are taken over' {
    $config = (Merge-GuardConfig $null)['config']
    Assert-Equal 'http://127.0.0.1:8095/api/public/v1/status' $config['boxStatusUrl'] 'built-in address of the device list'
    Assert-Equal '' $config['backup']['offsiteDir'] 'no second computer at first'
    $good = '{"boxMinPercent":0,"boxStatusUrl":"http://127.0.0.1:1/x","backup":{"offsiteDir":"\\\\pc\\share","maxOffsiteAgeHours":60}}'
    $settings = Merge-GuardConfig (ConvertFrom-JsonText $good)
    Assert-Equal 0 @($settings['problems']).Count 'all are valid'
    Assert-Equal 0 $settings['config']['boxMinPercent'] '0 switches the check of the boxes off'
    Assert-Equal '\\pc\share' $settings['config']['backup']['offsiteDir'] 'the folder on the second computer'
    Assert-Equal 60 $settings['config']['backup']['maxOffsiteAgeHours'] 'the age of the copy'
    Assert-Equal 27 $settings['config']['backup']['maxAgeHours'] 'the age of the backup stays built-in'
    $bad = '{"boxMinPercent":101,"boxStatusUrl":"x","backup":{"offsiteDir":null,"maxOffsiteAgeHours":0}}'
    Assert-Equal 4 @((Merge-GuardConfig (ConvertFrom-JsonText $bad))['problems']).Count 'every wrong value is named'
}

# ---------------------------------------------------------------- from raw answers to checks

Test-Case 'boxes that are away show that ADD cannot be reached from outside' {
    $check = Get-BoxCheck (New-TestBoxAnswer 42 17 13) 25
    Assert-Equal $true $check['ok'] 'a normal day'
    Assert-Equal '55 of 72 boxes connected' $check['detail'] 'a box with a broken machine is connected'
    Assert-Equal $true (Get-BoxCheck (New-TestBoxAnswer 18 54) 25)['ok'] 'exactly a quarter is allowed'
    Assert-Equal $false (Get-BoxCheck (New-TestBoxAnswer 17 55) 25)['ok'] 'less is not'
    Assert-Equal $false (Get-BoxCheck (New-TestBoxAnswer 0 72) 25)['ok'] 'nobody gets through'
    Assert-Equal $true (Get-BoxCheck (New-TestBoxAnswer 0 72) 0)['ok'] 'the check can be switched off'
    Assert-Equal $null (Get-BoxCheck (New-TestBoxAnswer 0 9) 25)['ok'] 'too few devices prove nothing'
    foreach ($status in @(-1, 0, 404, 503)) {
        Assert-Equal $null (Get-BoxCheck @{ status = $status; problem = ''; text = '' } 25)['ok'] ('answer {0} proves nothing' -f $status)
    }
    foreach ($text in @('', 'x', '[]', '{}', '{"devices":null}', '{"devices":[]}', '{"devices":"x"}', '{"devices":[1,2,3,4,5,6,7,8,9,10,11,12]}')) {
        Assert-Equal $null (Get-BoxCheck @{ status = 200; problem = ''; text = $text } 25)['ok'] ('a strange list proves nothing: {0}' -f $text)
    }

    $world = New-TestWorld
    Step-World $world @{ boxes_online = $false } 9
    Assert-Equal 0 $world['messages'].Count '9 minutes are not told'
    Step-World $world @{ boxes_online = $false } 1
    Assert-Equal 1 $world['messages'].Count '10 minutes are'
    Assert-Equal 'Most attendance boxes cannot reach ADD' $world['messages'][0]['subject'] 'subject'
    Assert-Match 'Only 55 of 72 attendance boxes are connected' $world['messages'][0]['body'] 'numbers'
    Assert-Match 'Ask the network team' $world['messages'][0]['body'] 'who can help'
    Assert-Match '55 of 72 attendance boxes connected\.' (Get-StatusLine @(Get-TestChecks $world @{}) $world['maintenance']) 'status line'
}

Test-Case 'the copy on the second computer has its own age' {
    $now = $script:Start
    $old = $now.AddDays(-30)
    $status = @{ lastSuccess = (Format-Iso $now.AddHours(-9)); lastOffsite = (Format-Iso $now.AddHours(-51)) }
    $check = Get-BackupCheck $status $false $old 51 $now 'backup_offsite'
    Assert-Equal $true $check['ok'] 'one missed night is allowed'
    Assert-Equal 'last copy on the second computer 2 days 3 hours ago' $check['detail'] 'detail'
    $status['lastOffsite'] = Format-Iso $now.AddHours(-51).AddMinutes(-1)
    Assert-Equal $false (Get-BackupCheck $status $false $old 51 $now 'backup_offsite')['ok'] 'two missed nights are not'
    Assert-Equal $true (Get-BackupCheck $status $false $old 27 $now)['ok'] 'the backup itself is fine meanwhile'
    $status['lastOffsite'] = $null
    Assert-Equal $false (Get-BackupCheck $status $false $old 51 $now 'backup_offsite')['ok'] 'never copied is a problem'
    Assert-Equal $null (Get-BackupCheck $status $false $now.AddHours(-2) 51 $now 'backup_offsite')['ok'] 'but not on the first day'

    $folder = New-TestFolder
    try {
        $path = Join-Path $folder 'backup-status.json'
        Save-TextFile $path (ConvertTo-Json -InputObject $status)
        $limits = (Get-DefaultConfig)['backup']
        Assert-Equal 'backup_age' ((@(Read-BackupCheck $path $old $limits $now) | ForEach-Object { $_['id'] }) -join ',') 'no second computer, no check'
        $limits['offsiteDir'] = '\\10.10.50.3\ADD-Backups'
        Assert-Equal 'backup_age,backup_offsite' ((@(Read-BackupCheck $path $old $limits $now) | ForEach-Object { $_['id'] }) -join ',') 'two checks with one'
    }
    finally { [System.IO.Directory]::Delete($folder, $true) }

    $script:Reads = 0
    $script:Content = ConvertTo-Json -InputObject $status
    function Read-TextFile {
        param($Path, $MaxBytes)
        $script:Reads = $script:Reads + 1
        if ($script:Reads -eq 1) { return @{ status = 'missing'; text = '' } }
        return @{ status = 'ok'; text = $script:Content }
    }
    Assert-Equal $true @(Read-BackupCheck 'x' $old (Get-DefaultConfig)['backup'] $now)[0]['ok'] 'a file that is being replaced just now raises no false alarm'

    $world = New-TestWorld
    $world['config']['backup']['offsiteDir'] = '\\10.10.50.3\ADD-Backups'
    Step-World $world @{ backup_offsite = $false } 1
    Assert-Equal 'The second copy of the ADD backup is too old' $world['messages'][0]['subject'] 'subject'
    Assert-Match 'the second computer \(10\.10\.50\.3\) is switched on' $world['messages'][0]['body'] 'the message names the computer'
}

Test-Case 'the answers of the programs are read correctly' {
    $run = @{ started = $true; timedOut = $false; exitCode = 0; output = "29.1.3`r`n"; errors = ''; problem = '' }
    Assert-Equal $true (Get-DockerCheck $run 20)['ok'] 'a version number is a good answer'
    $run['output'] = ''
    $run['exitCode'] = 1
    Assert-Equal $false (Get-DockerCheck $run 20)['ok'] 'an error is a failure'
    $run['timedOut'] = $true
    Assert-Equal $false (Get-DockerCheck $run 20)['ok'] 'no answer in time is a failure'
    $run['started'] = $false
    Assert-Equal $null (Get-DockerCheck $run 20)['ok'] 'a program that cannot start proves nothing'

    Assert-Equal $true (Get-WebCheck 'add_api' @{ status = 200; problem = '' })['ok'] 'status 200'
    Assert-Equal $false (Get-WebCheck 'add_api' @{ status = 503; problem = '' })['ok'] 'status 503'
    Assert-Equal $false (Get-WebCheck 'add_api' @{ status = 0; problem = 'x' })['ok'] 'no answer'
    Assert-Equal $null (Get-WebCheck 'add_api' @{ status = -1; problem = 'x' })['ok'] 'could not ask'

    $lines = @(
        'attendance-device-dashboard-postgres-1|running|Up 3 hours (healthy)|postgres|False',
        'attendance-device-dashboard-add-api-1|running|Up 2 minutes (unhealthy)|add-api|False',
        'attendance-device-dashboard-redis-1|exited|Exited (0) 3 minutes ago|redis|False',
        'attendance-device-dashboard-add-api-run-1a2b|exited|Exited (0) 2 days ago|add-api|True',
        'started_by_hand|exited|Exited (0) 2 days ago|add-api|',
        'garbage'
    )
    $containers = @(ConvertFrom-ContainerText ($lines -join "`r`n"))
    Assert-Equal 3 $containers.Count 'helpers and garbage are left out'
    $check = Get-ContainerCheck $containers
    Assert-Equal $false $check['ok'] 'two parts have a problem'
    Assert-Equal 'add-api (not healthy), redis (stopped)' ($check['facts']['problems'] -join ', ') 'both are named'
    Assert-Equal $false (Get-ContainerCheck @())['ok'] 'no ADD container at all is a problem'
    Assert-Equal $null (Get-ContainerCheck $null)['ok'] 'a list that could not be read is unknown'
    $starting = @(ConvertFrom-ContainerText 'attendance-device-dashboard-add-api-1|running|Up 5 seconds (health: starting)|add-api|False')
    Assert-Equal $true (Get-ContainerCheck $starting)['ok'] 'a part that is starting is fine'

    $quser = " USERNAME              SESSIONNAME        ID  STATE   IDLE TIME  LOGON TIME`r`n>administrator         rdp-tcp#1           1  Active          .  12/22/2026 9:00 AM`r`n asad.ullah                                2  Disc         1:20  12/22/2026 8:00 AM"
    Assert-Equal $true (Test-UserListed $quser 'Asad.ullah') 'a disconnected session counts as signed in'
    Assert-Equal $true (Test-UserListed $quser 'Administrator') 'the session of the caller is found too'
    Assert-Equal $false (Test-UserListed $quser 'Asad.ullah2') 'a longer name is somebody else'
    Assert-Equal $false (Test-UserListed $quser 'asad') 'a shorter name is somebody else'
    Assert-Equal $false (Test-UserListed '' 'Asad.ullah') 'nobody is signed in'

    Assert-Equal $true (Test-DeployRunning @('C:\Actions-Runner\bin.2.330.0\Runner.Worker.exe')) 'the runner of ADD'
    Assert-Equal $false (Test-DeployRunning @('C:\actions-runner-fwa-viewer\bin\Runner.Worker.exe')) 'the runner of the other project'
    Assert-Equal $false (Test-DeployRunning @()) 'no runner at work'
    Assert-Equal $null (Test-DeployRunning @('')) 'a path that cannot be read is unknown'
}

Test-Case 'numbers and ages are judged correctly' {
    $now = $script:Start
    Assert-Equal '80%' @(Get-MemoryChecks 1000 200 80 90)[1]['facts']['percentText'] 'memory in percent'
    Assert-Equal $false @(Get-MemoryChecks 1000 200 80 90)[1]['ok'] '80 percent is already the warning'
    Assert-Equal $true @(Get-MemoryChecks 1000 101 80 90)[0]['ok'] '89.9 percent is not almost full yet'
    Assert-Equal $null @(Get-MemoryChecks $null 101 80 90)[0]['ok'] 'memory that could not be read is unknown'
    Assert-Equal $true (Get-DiskCheck 'C:' (120 * 1GB) 120)['ok'] 'exactly the limit is fine'
    Assert-Equal $false (Get-DiskCheck 'C:' (119.9 * 1GB) 120)['ok'] 'less is not'
    Assert-Equal $false (Get-DiskCheck 'I:' 'missing' 100)['ok'] 'a missing disk is a problem'
    Assert-Equal $null (Get-DiskCheck 'I:' $null 100)['ok'] 'a disk that could not be read is unknown'
    Assert-Equal $true (Get-QuietCheck $now.AddMinutes(-45) 45 $now)['ok'] '45 quiet minutes are allowed'
    Assert-Equal $false (Get-QuietCheck $now.AddMinutes(-46) 45 $now)['ok'] '46 are not'
    Assert-Equal $null (Get-QuietCheck $null 45 $now)['ok'] 'no file, no answer'

    $status = @{ lastSuccess = (Format-Iso $now.AddHours(-27)) }
    $old = $now.AddDays(-30)
    Assert-Equal $true (Get-BackupCheck $status $false $old 27 $now)['ok'] 'a backup from 27 hours ago'
    $status['lastSuccess'] = Format-Iso $now.AddHours(-27).AddMinutes(-1)
    Assert-Equal $false (Get-BackupCheck $status $false $old 27 $now)['ok'] 'a minute older'
    Assert-Equal $null (Get-BackupCheck $null $false $now.AddHours(-23) 27 $now)['ok'] 'no file on the first day is unknown'
    Assert-Equal $false (Get-BackupCheck $null $false $now.AddHours(-24) 27 $now)['ok'] 'no file after the first day is a problem'
    Assert-Equal $false (Get-BackupCheck @{ lastSuccess = $null; lastError = 'x' } $false $old 27 $now)['ok'] 'never a good one is a problem'
    Assert-Equal $false (Get-BackupCheck @{ lastSuccess = '2099-01-01T00:00:00+05:00' } $false $old 27 $now)['ok'] 'a date in the future is not believed'
    Assert-Equal $null (Get-BackupCheck $null $true $old 27 $now)['ok'] 'a locked file is unknown'

    Assert-Equal 'less than a minute' (Format-Duration 0.4) 'short'
    Assert-Equal '1 minute' (Format-Duration 1.9) 'one minute'
    Assert-Equal '2 hours 5 minutes' (Format-Duration 125) 'hours'
    Assert-Equal '1 day 3 hours' (Format-Duration 1625) 'days'
    Assert-Equal $true (Test-HeartbeatDue '' $now) 'the first sign of life is due at once'
    Assert-Equal $false (Test-HeartbeatDue (Format-Iso $now.AddMinutes(-4)) $now) 'not after 4 minutes'
    Assert-Equal $true (Test-HeartbeatDue (Format-Iso $now.AddMinutes(-5)) $now) 'after 5 minutes'
    Assert-Equal $true (Test-HeartbeatDue (Format-Iso $now.AddDays(3)) $now) 'a time in the future cannot stop it'
}

Test-Case 'the repair result of a normal user is not trusted' {
    $now = $script:Start
    $text = '{{"outcome":"{0}","finishedAt":"{1}","message":"click http://evil"}}'
    $result = ConvertFrom-RepairText ($text -f 'repaired', (Format-Iso $now)) $now
    Assert-Equal 'repaired' $result['outcome'] 'a known word is taken over'
    Assert-Equal 2 $result.Count 'free text never is'
    Assert-Equal '' (ConvertFrom-RepairText ($text -f 'delete everything', (Format-Iso $now)) $now)['outcome'] 'an unknown word is not'
    Assert-Equal '' (ConvertFrom-RepairText ($text -f 'repaired', '2099-01-01T00:00:00+05:00') $now)['finishedAt'] 'a time in the future is not'
    foreach ($broken in @($null, '', '[]', '{"outcome":["repaired","x"]}', '{"outcome":{"a":1}}', 'x')) {
        Assert-Equal '' (ConvertFrom-RepairText $broken $now)['outcome'] ('broken result: {0}' -f $broken)
    }
}

Test-Case 'the repair touches only a dead Docker and only its own programs' {
    Assert-Equal $true (Test-DockerDead $false $false $false) 'two failures and a closed port'
    Assert-Equal $false (Test-DockerDead $true $true $false) 'Docker answers'
    Assert-Equal $false (Test-DockerDead $false $true $false) 'Docker answers the second time'
    Assert-Equal $false (Test-DockerDead $false $false $true) 'ADD can still be reached'
    $all = @(
        @{ id = 1; name = 'Docker Desktop'; session = 2 }, @{ id = 2; name = 'com.docker.backend'; session = 2 },
        @{ id = 3; name = 'docker'; session = 2 }, @{ id = 4; name = 'Docker Desktop'; session = 3 },
        @{ id = 5; name = 'com.docker.service'; session = 0 }, @{ id = 6; name = 'python'; session = 2 },
        @{ id = 7; name = 'llama-server'; session = 2 }, @{ id = 8; name = 'dockerd'; session = 2 }, @{ id = 9; name = 'wsl'; session = 2 }
    )
    $chosen = @(Select-DockerProcess -Processes $all -SessionId 2 | ForEach-Object { $_['id'] })
    Assert-Equal '1,2,3' ($chosen -join ',') 'only programs of Docker in the same session'
    $wide = ("Ubuntu`r`ndocker-desktop`r`ndocker-desktop-data`r`nkali-linux`r`n".ToCharArray() | ForEach-Object { "$_" + [char]0 }) -join ''
    Assert-Equal 'Ubuntu,kali-linux' (@(Select-OtherLinux $wide) -join ',') 'other Linux systems, as Windows writes them'
    Assert-Equal 'Ubuntu-22.04' (@(Select-OtherLinux "Ubuntu-22.04`n") -join ',') 'the same in plain text'
    Assert-Equal 0 (@(Select-OtherLinux 'There are no running distributions.').Count) 'a sentence is not a name'
    Assert-Equal 0 (@(Select-OtherLinux '').Count) 'no answer, no name'
    Assert-Equal 0 (@(Select-OtherLinux "Ubuntu & calc.exe`n--shutdown").Count) 'only a plain name is ever used in a command'
    Assert-Equal 300 (Get-StartWaitSeconds $script:Start.AddMinutes(-4) $script:Start) 'a new start gets 5 minutes'
    Assert-Equal 0 (Get-StartWaitSeconds $script:Start.AddMinutes(-5) $script:Start) 'an old one does not'
    Assert-Equal 0 (Get-StartWaitSeconds $null $script:Start) 'nothing to wait for'
}

Test-Case 'the repair script does nothing unless Docker is really dead' {
    $folder = New-TestFolder
    [void][System.IO.Directory]::CreateDirectory((Join-Path $folder 'repair'))
    . (Join-Path $script:Source 'docker-repair.ps1') -Root $folder
    $script:DesktopExe = Join-Path $folder 'Docker Desktop.exe'
    [System.IO.File]::WriteAllText($script:DesktopExe, 'not a program')
    # Inside this test these answer for Docker and Windows. Nothing real is closed or started.
    function Get-EngineState {
        $script:Fake['asked'] = $script:Fake['asked'] + 1
        if ($script:Fake['asked'] -ge $script:Fake['upAt']) { return $true }
        return $script:Fake['engine']
    }
    function Test-AddPort { return $script:Fake['port'] }
    function Test-AddAnswer { return $script:Fake['answer'] }
    function Test-DockerUpdate { return $script:Fake['update'] }
    function Get-DesktopStart { return $script:Fake['started'] }
    function Stop-DockerProcess { [void]$script:Fake['did'].Add('close') }
    function Invoke-NativeCommand {
        param($FilePath, $Arguments, $LimitMs)
        if ($Arguments -eq '--list --running --quiet') { return $script:Fake['linux'] }
        [void]$script:Fake['did'].Add(('{0} {1}' -f [System.IO.Path]::GetFileName($FilePath), $Arguments))
        return @{ timedOut = $false }
    }
    function Start-Process {
        param($FilePath, $ArgumentList, $WindowStyle)
        if ($ArgumentList) {
            if ($script:Fake['holdFails']) { throw 'no memory' }
            [void]$script:Fake['did'].Add(('{0} {1} {2}' -f [System.IO.Path]::GetFileName($FilePath), $ArgumentList, $WindowStyle))
            return
        }
        [void]$script:Fake['did'].Add('start')
        $script:Fake['upAt'] = $script:Fake['asked'] + $script:Fake['needs']
    }
    function Start-Sleep { param($Seconds, $Milliseconds) }
    function Write-Host { param($Object) }
    function Get-RepairRun {
        param([hashtable]$Change)
        $script:Fake = @{ engine = $false; port = $false; answer = $true; started = $null; update = $false; asked = 0; upAt = 1000000; needs = 3; did = (New-Object System.Collections.ArrayList); linux = @{ exitCode = -1; output = '' }; holdFails = $false }
        foreach ($name in @($Change.Keys)) { $script:Fake[$name] = $Change[$name] }
        Invoke-Repair
        $result = ConvertFrom-JsonText (Read-TextFile (Join-Path $script:Folder 'repair-result.json'))['text']
        return ('{0}: {1}' -f $result['outcome'], ($script:Fake['did'].ToArray() -join ', '))
    }
    try {
        Assert-Equal 'repaired: close, wsl.exe --terminate docker-desktop, start' (Get-RepairRun @{}) 'a dead Docker is closed and started again'
        $two = @{ exitCode = 0; output = "docker-desktop`r`nUbuntu`r`n" }
        $holds = 'wsl.exe --distribution Ubuntu --exec sleep 86400 Hidden'
        Assert-Equal ('repaired: {0}, close, wsl.exe --terminate docker-desktop, start' -f $holds) (Get-RepairRun @{ linux = $two }) 'another Linux system is kept awake before Docker is closed'
        Assert-Equal 'repaired: close, wsl.exe --terminate docker-desktop, start' (Get-RepairRun @{ linux = $two; holdFails = $true }) 'Docker is repaired even if that does not work'
        Assert-Equal 'not_needed: ' (Get-RepairRun @{ upAt = 1; linux = $two }) 'Docker answers'
        Assert-Equal 'not_needed: ' (Get-RepairRun @{ upAt = 2 }) 'Docker answers the second time'
        Assert-Equal 'not_needed: ' (Get-RepairRun @{ port = $true }) 'ADD can still be reached'
        Assert-Equal 'error: ' (Get-RepairRun @{ engine = $null }) 'docker.exe cannot be started'
        Assert-Equal 'not_needed: ' (Get-RepairRun @{ update = $true }) 'Docker Desktop is being updated'
        $just = [DateTimeOffset]::Now.AddMinutes(-1)
        Assert-Equal 'not_needed: ' (Get-RepairRun @{ started = $just; upAt = 5 }) 'a Docker that is just starting is left alone'
        $script:DesktopExe = Join-Path $folder 'missing.exe'
        Assert-Equal 'error: ' (Get-RepairRun @{}) 'nothing is closed when Docker Desktop could not be started after it'
        # In place of the real wait of 5 minutes: an update begins during it.
        function Wait-Until {
            param($Question, $Seconds)
            $script:Fake['update'] = $true
            return $false
        }
        Assert-Equal 'not_needed: ' (Get-RepairRun @{ started = $just }) 'an update that begins during the wait is seen too'
    }
    finally { [System.IO.Directory]::Delete($folder, $true) }
}

# ---------------------------------------------------------------- messages, queue and log

Test-Case 'every message is plain and complete' {
    $world = New-TestWorld
    foreach ($id in @('docker_engine', 'add_api', 'add_web', 'add_containers', 'memory_warn', 'memory_critical', 'disk_c', 'dialysis_task', 'dialysis_quiet', 'backup_age', 'user_session', 'boxes_online', 'backup_offsite')) {
        $one = New-TestWorld
        Step-World $one @{ $id = $false } 10
        Step-World $one @{ $id = $false } 1 200
        Step-World $one @{} 2
        Assert-Equal 3 $one['messages'].Count ('{0}: alert, reminder and good news' -f $id)
        foreach ($message in $one['messages'].ToArray()) { [void]$world['messages'].Add($message) }
    }
    Step-World $world $script:Down 60
    foreach ($reason in @('waiting', 'started', 'cooldown', 'running', 'start_failed', 'not_signed_in', 'sign_in_unknown', 'switched_off')) {
        $text = Get-DockerText -Since (Format-Iso $script:Start) -AddDown $true -Context @{ user = 'Asad.ullah'; repair = $reason; addOk = $false }
        Assert-Equal 4 $text.Count ('text for {0}' -f $reason)
        [void]$world['messages'].Add((New-GuardMessage 'alert' 'docker_engine' $text['subject'] @($text['wrong'], ('What the guard is doing: ' + $text['doing']), ('What you need to do: ' + $text['todo']))))
    }
    foreach ($message in $world['messages'].ToArray()) {
        $all = $message['subject'] + ' ' + $message['body']
        Assert-True ($all -notmatch 'WSL|commit|pipe|container|engine|HTTP|null|\{\d') ('no jargon and no gap: {0}' -f $all)
        Assert-True ($all -notmatch '[^\x0A\x20-\x7E]') ('plain letters: {0}' -f $message['subject'])
        Assert-True ($message['subject'].Length -le 90) ('short subject: {0}' -f $message['subject'])
        if ($message['kind'] -eq 'alert') {
            Assert-Match 'What the guard is doing: \S' $message['body'] $message['subject']
            Assert-Match 'What you need to do: \S' $message['body'] $message['subject']
        }
        else { Assert-Match 'It lasted .+Nothing to do' ($message['body'] -replace "`n", ' ') $message['subject'] }
    }
}

Test-Case 'the queue sends oldest first, five at most, and drops what is too old' {
    $folder = New-TestFolder
    try {
        $script:LogFolder = $folder
        $script:Posted = New-Object System.Collections.ArrayList
        $script:Answer = @{ ok = $true; answered = $true; problem = '' }
        $sender = {
            param($Url, $Json, $LimitMs)
            [void]$script:Posted.Add((ConvertFrom-JsonText $Json)['id'])
            return $script:Answer
        }
        $now = $script:Start
        $plan = Get-OutboxPlan -Items @(@{ name = 'a'; time = $now }, @{ name = 'b'; time = $now.AddMinutes(-1) }) -Now $now
        Assert-Equal 'b,a' ($plan['send'] -join ',') 'the time decides, not the name'
        foreach ($age in @(3, 50, 1, 7, 2, 6, 4, 5)) {
            [void](Add-OutboxMessage $folder (New-GuardMessage 'alert' ('hours_{0}' -f $age) 'subject' @('body')) $now.AddHours(-$age))
        }
        $mail = Send-Outbox -Folder $folder -RelayUrl '' -Now $now -Sender $sender
        Assert-Equal 0 $script:Posted.Count 'without an address nothing is sent'
        Assert-Equal 1 $mail['dropped'] 'more than 48 hours old is dropped'
        Assert-Equal 7 $mail['waiting'] 'the rest is kept'
        $mail = Send-Outbox -Folder $folder -RelayUrl 'https://relay.test/x' -Now $now -Sender $sender
        Assert-Equal 'hours_7,hours_6,hours_5,hours_4,hours_3' ($script:Posted.ToArray() -join ',') 'five, oldest first'
        Assert-Equal 2 $mail['waiting'] 'two are left'

        $script:Posted.Clear()
        $script:Answer = @{ ok = $false; answered = $false; problem = 'no internet' }
        $mail = Send-Outbox -Folder $folder -RelayUrl 'https://relay.test/x' -Now $now -Sender $sender
        Assert-Equal 1 $script:Posted.Count 'without internet one try is enough'
        Assert-Equal 2 $mail['waiting'] 'nothing is lost'
        $script:Posted.Clear()
        $script:Answer = @{ ok = $false; answered = $true; problem = 'refused' }
        $mail = Send-Outbox -Folder $folder -RelayUrl 'https://relay.test/x' -Now $now -Sender $sender
        Assert-Equal 'hours_2,hours_1' ($script:Posted.ToArray() -join ',') 'a refused message does not block the next one'

        [void](Add-OutboxMessage $folder (New-GuardMessage 'heartbeat' 'heartbeat' 's' @('one')) $now)
        [void](Add-OutboxMessage $folder (New-GuardMessage 'heartbeat' 'heartbeat' 's' @('two')) $now.AddMinutes(5))
        $beats = @([System.IO.Directory]::GetFiles($folder, '*-heartbeat-*.json'))
        Assert-Equal 1 $beats.Count 'only one sign of life waits'
        $data = ConvertFrom-JsonText (Read-TextFile $beats[0])['text']
        Assert-Equal 'two' $data['body'] 'the newest one'
        Assert-Equal 1 $data['v'] 'version of the message'
        Assert-Equal 'body,host,id,kind,subject,time,v' (@($data.Keys | Sort-Object) -join ',') 'the agreed fields'
        Assert-Equal 0 (Get-MinutesBetween $now.AddMinutes(5) $data['time']) 'the time of the message'

        [System.IO.File]::WriteAllText((Join-Path $folder 'broken.json'), '{"kind":')
        $name = Add-OutboxMessage $folder (New-GuardMessage 'test' 'test' 's' @('b')) $now
        $script:Posted.Clear()
        $script:Answer = @{ ok = $true; answered = $true; problem = '' }
        $mail = Send-Outbox -Folder $folder -RelayUrl 'https://relay.test/x' -Now $now -Sender $sender -Only $name
        Assert-Equal 'test' ($script:Posted.ToArray() -join ',') 'the test message goes alone'
        Assert-Equal $false ([System.IO.File]::Exists((Join-Path $folder 'broken.json'))) 'a broken message is put aside'
    }
    finally {
        $script:LogFolder = ''
        [System.IO.Directory]::Delete($folder, $true)
    }
}

Test-Case 'a whole run looks, remembers, repairs, queues and sends' {
    $folder = New-TestFolder
    $script:Fake = @{ broken = $script:Down; repairs = 0; online = $false; posted = (New-Object System.Collections.ArrayList) }
    # Inside this test these three answer for the server, the Task Scheduler and the internet.
    function Get-AllChecks {
        param($Config, $Paths, $InstalledAt, $Now)
        $world = New-TestWorld
        $world['now'] = $Now
        return @{ checks = @(Get-TestChecks $world $script:Fake['broken']); facts = $world['facts'] }
    }
    function Start-RepairTask {
        param($TaskName)
        $script:Fake['repairs'] = $script:Fake['repairs'] + 1
        return ''
    }
    function Send-RelayMessage {
        param($Url, $Json, $LimitMs)
        if (-not $script:Fake['online']) { return @{ ok = $false; answered = $false; problem = ('no way to {0}' -f $Url) } }
        [void]$script:Fake['posted'].Add((ConvertFrom-JsonText $Json)['kind'])
        return @{ ok = $true; answered = $true; problem = '' }
    }
    try {
        $config = Join-Path $folder 'config'
        [void][System.IO.Directory]::CreateDirectory($config)
        Save-TextFile (Join-Path $config 'guard.json') '{"relayUrl":"https://relay.test/SECRET"}'
        for ($i = 0; $i -lt 4; $i++) { Invoke-NormalRun $folder }
        $outbox = Join-Path $folder 'outbox'
        Assert-Equal 1 $script:Fake['repairs'] 'the repair is started once'
        Assert-Equal 2 @([System.IO.Directory]::GetFiles($outbox, '*.json')).Count 'without internet the sign of life and the alert wait'

        $script:Fake['online'] = $true
        $script:Fake['broken'] = @{}
        for ($i = 0; $i -lt 3; $i++) { Invoke-NormalRun $folder }
        Assert-Equal 'heartbeat,alert,recovery' ($script:Fake['posted'].ToArray() -join ',') 'everything arrives once and in order'
        Assert-Equal 0 @([System.IO.Directory]::GetFiles($outbox, '*.json')).Count 'the queue is empty'

        $path = Join-Path (Join-Path $folder 'state') 'guard-state.json'
        [System.IO.File]::WriteAllText($path, '{"alerts":')
        Invoke-NormalRun $folder
        Assert-Equal 1 (Read-GuardState $path $true)['alerts']['add_api']['oks'] 'a broken state is replaced by a new one'
        Assert-Equal 0 $script:ExitCode 'no run failed'

        $log = (Read-TextFile @([System.IO.Directory]::GetFiles((Join-Path $folder 'logs'), 'guard-*.log'))[0])['text']
        Assert-Match 'repair task was started' $log 'the repair is in the log'
        Assert-Match 'no way to \[relay address\]' $log 'the reason for waiting is in the log'
        Assert-True ($log -notmatch 'SECRET') 'the address of the relay is not'
    }
    finally {
        $script:LogFolder = ''
        $script:RelayUrl = ''
        [System.IO.Directory]::Delete($folder, $true)
    }
}

Test-Case 'the relay address stays out of the log and old logs go' {
    $secret = 'https://script.google.com/macros/s/AKfycbSECRET/exec'
    $folder = New-TestFolder
    try {
        $script:LogFolder = $folder
        $script:RelayUrl = 'https://relay.test/SECRET'
        Write-GuardLog ('failed at {0} and {1} and https://script.googleusercontent.com/x?SECRET' -f $secret, $script:RelayUrl)
        $files = @([System.IO.Directory]::GetFiles($folder, 'guard-*.log'))
        Assert-Equal 1 $files.Count 'one file for today'
        $log = (Read-TextFile $files[0])['text']
        Assert-Match 'failed at \[relay address\] and \[relay address\]' $log 'the address is replaced'
        Assert-True ($log -notmatch 'SECRET') 'no part of it is left'
    }
    finally {
        $script:LogFolder = ''
        $script:RelayUrl = ''
        [System.IO.Directory]::Delete($folder, $true)
    }
    $names = @('guard-2026-11-21.log', 'guard-2026-11-22.log', 'guard-2026-12-22.log', 'backup-2020-01-01.log', 'guard-x.log')
    Assert-Equal 'guard-2026-11-21.log' (@(Get-ExpiredLogNames -Names $names -Prefix 'guard' -Now $script:Start) -join ',') '30 days are kept, other files are left alone'
}

Test-Case 'no script contains a forbidden command' {
    $forbidden = @(
        '--shutdown', '--unregister', '\b(system|volume|image|container|builder|network)\s+prune\b', '\bcompose\b[^\r\n]*\bdown\b',
        '\bvolume\s+rm\b', 'Restart-Computer', 'Stop-Computer', '\bshutdown(\.exe)?\s+[/-]'
    )
    $files = @([System.IO.Directory]::GetFiles($script:Source, '*.ps1'))
    Assert-True ($files.Count -ge 3) 'the scripts are there'
    foreach ($file in $files) {
        $leaf = [System.IO.Path]::GetFileName($file)
        $text = [System.IO.File]::ReadAllText($file)
        $code = [regex]::Replace($text, '(?s)<#.*?#>', '')
        $code = [regex]::Replace($code, '(?m)^\s*#.*$', '')
        foreach ($pattern in $forbidden) { Assert-True ($code -notmatch $pattern) ('{0} must not contain {1}' -f $leaf, $pattern) }
        foreach ($match in [regex]::Matches($code, '--terminate\s+([^\s'']+)')) {
            Assert-Equal 'docker-desktop' $match.Groups[1].Value ('{0} ends only the Linux system of Docker' -f $leaf)
        }
    }
    foreach ($leaf in @('guard-core.ps1', 'guard.ps1', 'docker-repair.ps1')) {
        $path = Join-Path $script:Source $leaf
        $text = [System.IO.File]::ReadAllText($path)
        Assert-True ($text -notmatch 'prune') ('{0} does not even mention it' -f $leaf)
        Assert-True ($text -notmatch '[^\x00-\x7F]') ('{0} is plain ASCII' -f $leaf)
        $tokens = $null
        $problems = $null
        [void][System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$problems)
        Assert-Equal 0 @($problems).Count ('{0} has no syntax error' -f $leaf)
    }
}

Write-Host ''
if ($script:Failed.Count -gt 0) {
    foreach ($line in $script:Failed) { Write-Host ('FAILED: {0}' -f $line) }
    Write-Host ('{0} checks passed, {1} failed' -f $script:Passed, $script:Failed.Count)
    exit 1
}
Write-Host ('{0} guard checks passed' -f $script:Passed)
exit 0
