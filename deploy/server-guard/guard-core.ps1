# Server Guard: decisions and shared tools.
#
# Part 1 decides. These functions get all data and the current time as arguments and never touch
# Docker, the network, the disk or the clock, so tests/test-guard.ps1 can run them on any computer.
# Part 2 holds the small tools that guard.ps1 and docker-repair.ps1 share.
#
# A function that gives back a list writes its items one by one: call it inside @( ).
# Runs in Windows PowerShell 5.1 and PowerShell 7. Keep this file ASCII only.

Set-StrictMode -Version 2

# ==================================================================== Part 1: decisions

# ---------------------------------------------------------------- times, texts and plain data

function Format-Iso {
    [CmdletBinding()]
    param([DateTimeOffset]$Time)
    return $Time.ToString("yyyy-MM-dd'T'HH:mm:sszzz", [System.Globalization.CultureInfo]::InvariantCulture)
}

function ConvertTo-Time {
    # Gives a DateTimeOffset, or $null when the value is not a full date and time.
    [CmdletBinding()]
    param($Value)
    if ($null -eq $Value) { return $null }
    if ($Value -is [DateTimeOffset]) { return $Value }
    if ($Value -is [DateTime]) { return ([DateTimeOffset]$Value) }
    $text = ([string]$Value).Trim()
    if ($text -notmatch '^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}') { return $null }
    $time = [DateTimeOffset]::MinValue
    $culture = [System.Globalization.CultureInfo]::InvariantCulture
    $style = [System.Globalization.DateTimeStyles]::AssumeLocal
    if ([DateTimeOffset]::TryParse($text, $culture, $style, [ref]$time)) { return $time }
    return $null
}

function Get-MinutesBetween {
    # $null when one of the two times is missing or broken.
    [CmdletBinding()]
    param($From, $To)
    $start = ConvertTo-Time $From
    $end = ConvertTo-Time $To
    if (($null -eq $start) -or ($null -eq $end)) { return $null }
    return ($end.UtcDateTime - $start.UtcDateTime).TotalMinutes
}

function Format-When {
    [CmdletBinding()]
    param($Time)
    $value = ConvertTo-Time $Time
    if ($null -eq $value) { return 'an unknown time' }
    return $value.ToString("HH:mm 'on' d MMM yyyy", [System.Globalization.CultureInfo]::InvariantCulture)
}

function Format-Count {
    [CmdletBinding()]
    param([int]$Number, [string]$Word)
    if ($Number -eq 1) { return ('1 {0}' -f $Word) }
    return ('{0} {1}s' -f $Number, $Word)
}

function Format-Duration {
    [CmdletBinding()]
    param([double]$Minutes)
    $total = [int][math]::Floor($Minutes)
    if ($total -lt 1) { return 'less than a minute' }
    $days = [int][math]::Floor($total / 1440)
    $hours = [int][math]::Floor(($total % 1440) / 60)
    $rest = $total % 60
    $parts = @()
    if ($days -gt 0) { $parts += (Format-Count $days 'day') }
    if ($hours -gt 0) { $parts += (Format-Count $hours 'hour') }
    if (($rest -gt 0) -and ($days -eq 0)) { $parts += (Format-Count $rest 'minute') }
    return ($parts -join ' ')
}

function ConvertTo-SafeText {
    # One short line of plain ASCII, whatever came in.
    [CmdletBinding()]
    param($Text, [int]$MaxLength = 200)
    if ($null -eq $Text) { return '' }
    $clean = [regex]::Replace([string]$Text, '[^\x21-\x7E]+', ' ').Trim()
    if ($clean.Length -gt $MaxLength) { $clean = $clean.Substring(0, $MaxLength) + '...' }
    return $clean
}

function Protect-LogText {
    # The relay address is the only key to the mailbox, so it never reaches a log or a screen.
    [CmdletBinding()]
    param([string]$Text, [string]$RelayUrl)
    $clean = $Text
    if (-not [string]::IsNullOrEmpty($RelayUrl)) { $clean = $clean.Replace($RelayUrl, '[relay address]') }
    return [regex]::Replace($clean, 'https?://script\.google[^\s"]*', '[relay address]')
}

function Test-IsList {
    [CmdletBinding()]
    param($Value)
    if (($null -eq $Value) -or ($Value -is [string])) { return $false }
    if ($Value -is [System.Collections.IDictionary]) { return $false }
    return ($Value -is [System.Collections.IEnumerable])
}

function ConvertTo-PlainData {
    # Deep copy as hashtables, arrays and simple values. Dates become ISO text.
    [CmdletBinding()]
    param($Value)
    if ($null -eq $Value) { return $null }
    if ($Value -is [string]) { return $Value }
    if (($Value -is [DateTime]) -or ($Value -is [DateTimeOffset])) { return (Format-Iso (ConvertTo-Time $Value)) }

    $source = @{}
    if ($Value -is [System.Collections.IDictionary]) {
        foreach ($entry in $Value.GetEnumerator()) { $source[[string]$entry.Key] = $entry.Value }
    }
    elseif ($Value -is [System.Management.Automation.PSCustomObject]) {
        foreach ($property in $Value.PSObject.Properties) { $source[$property.Name] = $property.Value }
    }
    else {
        return $Value
    }

    $copy = @{}
    foreach ($entry in $source.GetEnumerator()) {
        if (Test-IsList $entry.Value) {
            $copy[$entry.Key] = @(foreach ($item in $entry.Value) { ConvertTo-PlainData $item })
        }
        else {
            $copy[$entry.Key] = ConvertTo-PlainData $entry.Value
        }
    }
    return $copy
}

function ConvertFrom-JsonText {
    # Gives a hashtable, or $null when the text is not a JSON object.
    [CmdletBinding()]
    param([string]$Text)
    if ([string]::IsNullOrWhiteSpace($Text)) { return $null }
    try { $parsed = ConvertFrom-Json -InputObject $Text -ErrorAction Stop }
    catch { return $null }
    if ($parsed -isnot [System.Management.Automation.PSCustomObject]) { return $null }
    return (ConvertTo-PlainData $parsed)
}

function Get-Field {
    # Reads one value from a hashtable that may be missing or incomplete.
    [CmdletBinding()]
    param($Data, [string]$Name, $Default = $null)
    if ($Data -isnot [System.Collections.IDictionary]) { return $Default }
    if (-not $Data.Contains($Name)) { return $Default }
    if ($null -eq $Data[$Name]) { return $Default }
    return $Data[$Name]
}

function ConvertTo-Number {
    # $null when the value is not a number between the two limits.
    [CmdletBinding()]
    param($Value, [double]$Minimum, [double]$Maximum)
    if (($null -eq $Value) -or ($Value -is [bool])) { return $null }
    $culture = [System.Globalization.CultureInfo]::InvariantCulture
    $style = [System.Globalization.NumberStyles]::Float
    $number = [double]0
    $text = [System.Convert]::ToString($Value, $culture)
    if (-not [double]::TryParse($text, $style, $culture, [ref]$number)) { return $null }
    if (($number -ge $Minimum) -and ($number -le $Maximum)) { return $number }
    return $null
}

function ConvertTo-Count {
    [CmdletBinding()]
    param($Value)
    $number = ConvertTo-Number $Value 0 1000000000
    if ($null -eq $number) { return 0 }
    return [int]$number
}

# ---------------------------------------------------------------- settings

function Get-DefaultConfig {
    return @{
        relayUrl              = ''
        dockerExe             = 'C:\Program Files\Docker\Docker\resources\bin\docker.exe'
        composeProject        = 'attendance-device-dashboard'
        apiHealthUrl          = 'http://127.0.0.1:8096/health/ready'
        webHealthUrl          = 'http://127.0.0.1:8095/health/ui'
        boxStatusUrl          = 'http://127.0.0.1:8095/api/public/v1/status'
        boxMinPercent         = 15
        dockerUser            = 'Asad.ullah'
        repairTaskName        = 'StateLife Docker Repair'
        autoRepair            = $true
        memoryWarnPercent     = 80
        memoryCriticalPercent = 90
        memoryReleasePercent  = 86
        diskWarnGB            = @{ 'C:' = 120; 'I:' = 100 }
        dialysis              = @{
            taskName        = 'Dialysis harness live'
            stateDir        = 'C:\Users\Asad.ullah\Desktop\dialysis_harness\state'
            heartbeatFiles  = @('run.log', 'live.out', 'report.csv', 'results.jsonl')
            maxQuietMinutes = 45
        }
        backup                = @{ maxAgeHours = 27; offsiteDir = ''; maxOffsiteAgeHours = 51 }
    }
}

function Merge-GuardConfig {
    # Puts the valid values of guard.json over the built-in ones. A wrong value is named in
    # "problems" (without the value itself) and the built-in one stays.
    [CmdletBinding()]
    param($Data)
    $config = Get-DefaultConfig
    if ($Data -isnot [System.Collections.IDictionary]) {
        return @{ config = $config; problems = @('guard.json is missing or broken, the built-in settings are used') }
    }
    $wrong = New-Object System.Collections.ArrayList

    $patterns = @{
        relayUrl       = '^(https://\S+)?$'
        dockerExe      = '^[^"]+\.exe$'
        composeProject = '^[a-z0-9][a-z0-9_-]*$'
        apiHealthUrl   = '^https?://\S+$'
        webHealthUrl   = '^https?://\S+$'
        boxStatusUrl   = '^https?://\S+$'
        dockerUser     = '^[^\\/"]+$'
        repairTaskName = '^[^"]+$'
    }
    foreach ($name in @($patterns.Keys)) {
        if (-not $Data.Contains($name)) { continue }
        $value = $Data[$name]
        if (($value -is [string]) -and ($value.Trim() -match $patterns[$name])) { $config[$name] = $value.Trim() }
        else { [void]$wrong.Add($name) }
    }

    foreach ($name in @('memoryWarnPercent', 'memoryCriticalPercent', 'memoryReleasePercent')) {
        if (-not $Data.Contains($name)) { continue }
        $number = ConvertTo-Number $Data[$name] 1 100
        if ($null -ne $number) { $config[$name] = $number } else { [void]$wrong.Add($name) }
    }

    if ($Data.Contains('boxMinPercent')) {
        $number = ConvertTo-Number $Data['boxMinPercent'] 0 100
        if ($null -ne $number) { $config['boxMinPercent'] = $number } else { [void]$wrong.Add('boxMinPercent') }
    }

    if ($Data.Contains('autoRepair')) {
        if ($Data['autoRepair'] -is [bool]) { $config['autoRepair'] = $Data['autoRepair'] }
        else { [void]$wrong.Add('autoRepair') }
    }

    if ($Data.Contains('diskWarnGB')) {
        $disks = @{}
        $bad = ($Data['diskWarnGB'] -isnot [System.Collections.IDictionary])
        if (-not $bad) {
            foreach ($entry in $Data['diskWarnGB'].GetEnumerator()) {
                $number = ConvertTo-Number $entry.Value 1 1000000
                if (($entry.Key -match '^[A-Za-z]:?$') -and ($null -ne $number)) {
                    $disks[$entry.Key.Substring(0, 1).ToUpperInvariant() + ':'] = $number
                }
                else { $bad = $true }
            }
        }
        if (($disks.Count -gt 0) -or (-not $bad)) { $config['diskWarnGB'] = $disks }
        if ($bad) { [void]$wrong.Add('diskWarnGB') }
    }

    if ($Data.Contains('dialysis')) {
        $section = $Data['dialysis']
        if ($section -isnot [System.Collections.IDictionary]) { [void]$wrong.Add('dialysis') }
        else {
            foreach ($name in @('taskName', 'stateDir')) {
                if (-not $section.Contains($name)) { continue }
                $value = $section[$name]
                if (($value -is [string]) -and ($value.Trim() -match '^[^"]+$')) { $config['dialysis'][$name] = $value.Trim() }
                else { [void]$wrong.Add('dialysis.' + $name) }
            }
            if ($section.Contains('maxQuietMinutes')) {
                $number = ConvertTo-Number $section['maxQuietMinutes'] 1 100000
                if ($null -ne $number) { $config['dialysis']['maxQuietMinutes'] = $number }
                else { [void]$wrong.Add('dialysis.maxQuietMinutes') }
            }
            if ($section.Contains('heartbeatFiles')) {
                $files = @(foreach ($file in @($section['heartbeatFiles'])) {
                    if (($file -is [string]) -and ($file -match '^[^\\/:*?"<>|]+$')) { $file }
                })
                if ($files.Count -gt 0) { $config['dialysis']['heartbeatFiles'] = $files }
                else { [void]$wrong.Add('dialysis.heartbeatFiles') }
            }
        }
    }

    if ($Data.Contains('backup')) {
        $section = $Data['backup']
        if ($section -isnot [System.Collections.IDictionary]) { [void]$wrong.Add('backup') }
        else {
            foreach ($name in @('maxAgeHours', 'maxOffsiteAgeHours')) {
                if (-not $section.Contains($name)) { continue }
                $number = ConvertTo-Number $section[$name] 1 1000
                if ($null -ne $number) { $config['backup'][$name] = $number }
                else { [void]$wrong.Add('backup.' + $name) }
            }
            if ($section.Contains('offsiteDir')) {
                if ($section['offsiteDir'] -is [string]) { $config['backup']['offsiteDir'] = $section['offsiteDir'].Trim() }
                else { [void]$wrong.Add('backup.offsiteDir') }
            }
        }
    }

    $problems = @(foreach ($name in $wrong) { '{0} in guard.json is not valid, the built-in value is used' -f $name })
    return @{ config = $config; problems = $problems }
}

function Get-MaintenanceState {
    # Text is the content of maintenance.json, or $null when there is no such file. A flag that
    # is broken or ends more than 12 hours from now is ignored, so it can never mute the guard for good.
    [CmdletBinding()]
    param($Text, [DateTimeOffset]$Now)
    $result = @{ active = $false; until = ''; reason = ''; problem = '' }
    if ($null -eq $Text) { return $result }
    $data = ConvertFrom-JsonText ([string]$Text)
    $until = ConvertTo-Time (Get-Field $data 'until')
    if ($null -eq $until) {
        $result['problem'] = 'maintenance.json is broken and is ignored'
        return $result
    }
    $left = Get-MinutesBetween $Now $until
    if ($left -gt 720) {
        $result['problem'] = 'maintenance.json ends more than 12 hours from now and is ignored'
        return $result
    }
    if ($left -le 0) { return $result }
    $result['active'] = $true
    $result['until'] = Format-Iso $until
    $result['reason'] = ConvertTo-SafeText (Get-Field $data 'reason') 120
    return $result
}

# ---------------------------------------------------------------- from raw facts to checks

function New-Check {
    # Ok: $true, $false or $null for "could not find out". Detail goes to the log and the dry run
    # table, facts are the numbers for the messages.
    [CmdletBinding()]
    param([string]$Id, $Ok, [string]$Detail, [hashtable]$Facts = @{})
    return @{ id = $Id; ok = $Ok; detail = $Detail; facts = $Facts }
}

function Get-CheckMap {
    [CmdletBinding()]
    param([object[]]$Checks)
    $map = @{}
    foreach ($check in $Checks) { $map[$check['id']] = $check }
    return $map
}

function Get-CheckName {
    [CmdletBinding()]
    param([string]$Id)
    if ($Id -like 'disk_*') { return ('disk {0}:' -f $Id.Substring(5).ToUpperInvariant()) }
    $names = @{
        docker_engine   = 'Docker'
        add_api         = 'ADD'
        add_web         = 'ADD web page'
        add_containers  = 'parts of ADD'
        boxes_online    = 'connection of the attendance boxes'
        memory_warn     = 'memory'
        memory_critical = 'memory'
        dialysis_task   = 'dialysis job'
        dialysis_quiet  = 'dialysis activity'
        backup_age      = 'ADD backup'
        backup_offsite  = 'second copy of the ADD backup'
        user_session    = 'sign-in of the Docker user'
    }
    if ($names.ContainsKey($Id)) { return $names[$Id] }
    return $Id
}

function Get-DockerCheck {
    # Run: result of "docker version". A program that could not even start proves nothing.
    [CmdletBinding()]
    param([hashtable]$Run, [int]$LimitSeconds)
    if (-not $Run['started']) {
        return (New-Check 'docker_engine' $null ('docker.exe could not be started: {0}' -f (ConvertTo-SafeText $Run['problem'] 120)))
    }
    if ($Run['timedOut']) { return (New-Check 'docker_engine' $false ('no answer in {0} seconds' -f $LimitSeconds)) }
    $version = $Run['output'].Trim()
    if (($Run['exitCode'] -eq 0) -and ($version -match '^\d+\.\d+\S*$')) {
        return (New-Check 'docker_engine' $true ('version {0}' -f (ConvertTo-SafeText $version 40)))
    }
    return (New-Check 'docker_engine' $false ('no answer: {0}' -f (ConvertTo-SafeText $Run['errors'] 120)))
}

function Get-WebCheck {
    # Answer: result of Complete-HttpCheck. Only status 200 is good.
    [CmdletBinding()]
    param([string]$Id, [hashtable]$Answer)
    $problem = ConvertTo-SafeText $Answer['problem'] 120
    if ($Answer['status'] -lt 0) { return (New-Check $Id $null ('could not be asked: {0}' -f $problem)) }
    if ($Answer['status'] -eq 0) { return (New-Check $Id $false ('no answer: {0}' -f $problem)) }
    return (New-Check $Id ($Answer['status'] -eq 200) ('HTTP {0}' -f $Answer['status']))
}

function Get-BoxCheck {
    # The attendance boxes are all over the country, so they show whether ADD can be reached from
    # outside: the internet line, the firewall, the internet name and the certificate. The server
    # cannot open its own public address. Answer: the device list of ADD from Complete-HttpCheck.
    [CmdletBinding()]
    param([hashtable]$Answer, [double]$MinPercent)
    if ($Answer['status'] -ne 200) { return (New-Check 'boxes_online' $null 'ADD did not give the list of its devices') }
    $total = 0
    $away = 0
    foreach ($device in @(Get-Field (ConvertFrom-JsonText $Answer['text']) 'devices')) {
        if ($device -isnot [System.Collections.IDictionary]) { continue }
        $total = $total + 1
        if ((Get-Field $device 'reason_code' '') -eq 'no_internet') { $away = $away + 1 }
    }
    if ($total -lt 10) { return (New-Check 'boxes_online' $null ('the list has only {0} devices' -f $total)) }
    $connected = $total - $away
    $detail = '{0} of {1} boxes connected' -f $connected, $total
    return (New-Check 'boxes_online' (($connected * 100) -ge ($total * $MinPercent)) $detail @{ connected = $connected; total = $total })
}

function Get-TaskCheck {
    # State: running, ready, disabled, queued, missing or unknown.
    [CmdletBinding()]
    param([string]$State)
    if ($State -eq 'running') { return (New-Check 'dialysis_task' $true 'the task is running') }
    if ($State -eq 'unknown') { return (New-Check 'dialysis_task' $null 'the state of the task could not be read') }
    return (New-Check 'dialysis_task' $false ('the task is {0}' -f $State))
}

function Get-MemoryChecks {
    # Sizes in KB as Windows reports them (memory plus page files). Writes two checks.
    [CmdletBinding()]
    param($TotalKB, $FreeKB, [double]$WarnPercent, [double]$CriticalPercent)
    $total = ConvertTo-Number $TotalKB 1 1000000000000000
    $free = ConvertTo-Number $FreeKB 0 1000000000000000
    if (($null -eq $total) -or ($null -eq $free)) {
        New-Check 'memory_critical' $null 'memory use could not be read'
        New-Check 'memory_warn' $null 'memory use could not be read'
        return
    }
    $percent = (($total - $free) / $total) * 100
    $facts = @{
        percent     = $percent
        percentText = '{0}%' -f [int][math]::Floor($percent)
        usedGB      = [int][math]::Round(($total - $free) / 1048576)
        totalGB     = [int][math]::Round($total / 1048576)
    }
    $detail = '{0} used, {1} of {2} GB' -f $facts['percentText'], $facts['usedGB'], $facts['totalGB']
    New-Check 'memory_critical' ($percent -lt $CriticalPercent) $detail $facts
    New-Check 'memory_warn' ($percent -lt $WarnPercent) $detail $facts
}

function Get-DiskCheck {
    # FreeBytes: a number, 'missing' when the drive is not there, $null when it could not be read.
    [CmdletBinding()]
    param([string]$Drive, $FreeBytes, [double]$WarnGB)
    $id = 'disk_' + $Drive.Substring(0, 1).ToLowerInvariant()
    $facts = @{ drive = $Drive; warnGB = $WarnGB }
    if ($null -eq $FreeBytes) { return (New-Check $id $null 'free space could not be read' $facts) }
    if ($FreeBytes -is [string]) { return (New-Check $id $false 'the drive is not there' $facts) }
    $facts['freeGB'] = [int][math]::Floor([double]$FreeBytes / 1GB)
    $detail = '{0} GB free, limit {1} GB' -f $facts['freeGB'], $WarnGB
    return (New-Check $id ($facts['freeGB'] -ge $WarnGB) $detail $facts)
}

function Get-QuietCheck {
    # Newest: last write time of the newest heartbeat file, or $null.
    [CmdletBinding()]
    param($Newest, [double]$MaxQuietMinutes, [DateTimeOffset]$Now)
    $minutes = Get-MinutesBetween $Newest $Now
    if ($null -eq $minutes) { return (New-Check 'dialysis_quiet' $null 'no heartbeat file could be read') }
    if ($minutes -lt 0) { $minutes = 0 }
    $facts = @{ lastWrite = (Format-Iso (ConvertTo-Time $Newest)); minutes = $minutes }
    $detail = 'last sign of life {0} ago' -f (Format-Duration $minutes)
    return (New-Check 'dialysis_quiet' ($minutes -le $MaxQuietMinutes) $detail $facts)
}

function Get-BackupCheck {
    # Status: content of backup-status.json, $null when the file is missing or broken.
    # Unreadable: the file is there but was locked, so nothing is known this time.
    # Id: backup_age for the backup itself, backup_offsite for its copy on the second computer.
    [CmdletBinding()]
    param([hashtable]$Status, [bool]$Unreadable, $InstalledAt, [double]$MaxAgeHours, [DateTimeOffset]$Now, [string]$Id = 'backup_age')
    if ($Unreadable) { return (New-Check $Id $null 'backup-status.json could not be read this time') }
    $field = 'lastSuccess'
    $what = 'good backup'
    if ($Id -eq 'backup_offsite') {
        $field = 'lastOffsite'
        $what = 'copy on the second computer'
    }
    $last = ConvertTo-Time (Get-Field $Status $field)
    $age = Get-MinutesBetween $last $Now
    if (($null -eq $age) -or ($age -lt -60)) {
        $installed = Get-MinutesBetween $InstalledAt $Now
        if (($null -eq $installed) -or ($installed -lt 1440)) {
            return (New-Check $Id $null ('no {0} yet, still within the first 24 hours' -f $what))
        }
        return (New-Check $Id $false ('no {0} yet' -f $what) @{ maxAgeHours = $MaxAgeHours })
    }
    if ($age -lt 0) { $age = 0 }
    $facts = @{ lastSuccess = (Format-Iso $last); ageMinutes = $age; maxAgeHours = $MaxAgeHours }
    $detail = 'last {0} {1} ago' -f $what, (Format-Duration $age)
    return (New-Check $Id ($age -le ($MaxAgeHours * 60)) $detail $facts)
}

function ConvertFrom-ContainerText {
    # Lines of "name|state|status|service|one-off". Only the containers that Docker Compose keeps
    # running have the mark False. Helpers that run once, or that somebody starts by hand from the
    # same image, are not a part of ADD and must never be started again.
    [CmdletBinding()]
    param([string]$Text)
    foreach ($line in ($Text -split "`r?`n")) {
        $parts = @($line.Trim() -split '\|')
        if ($parts.Count -lt 5) { continue }
        if ($parts[4].Trim() -ne 'False') { continue }
        $name = @($parts[0] -split ',')[0].Trim()
        $service = $parts[3].Trim()
        if ($service -eq '') { $service = $name }
        @{ name = $name; state = $parts[1].Trim().ToLowerInvariant(); status = $parts[2].Trim(); service = $service }
    }
}

function Get-ContainerProblem {
    # Empty text means the container is fine.
    [CmdletBinding()]
    param([hashtable]$Container)
    if ($Container['state'] -eq 'running') {
        if ($Container['status'] -like '*unhealthy*') { return 'not healthy' }
        return ''
    }
    $words = @{
        exited = 'stopped'; created = 'not started'; restarting = 'restarting again and again'
        paused = 'paused'; dead = 'broken'
    }
    if ($words.ContainsKey($Container['state'])) { return $words[$Container['state']] }
    return 'not running'
}

function Get-ContainerCheck {
    # Containers: list from ConvertFrom-ContainerText, or $null when it could not be read.
    [CmdletBinding()]
    param($Containers, [string]$WhyUnknown = 'the list could not be read')
    if ($null -eq $Containers) { return (New-Check 'add_containers' $null $WhyUnknown @{ containers = $null }) }
    $all = @($Containers)
    $problems = @(foreach ($container in $all) {
        $problem = Get-ContainerProblem $container
        if ($problem -ne '') { '{0} ({1})' -f $container['service'], $problem }
    })
    $facts = @{ containers = $all; count = $all.Count; problems = $problems }
    if ($all.Count -eq 0) { return (New-Check 'add_containers' $false 'no ADD container was found' $facts) }
    if ($problems.Count -eq 0) { return (New-Check 'add_containers' $true ('{0} running' -f $all.Count) $facts) }
    $detail = '{0} of {1} with a problem: {2}' -f $problems.Count, $all.Count, ($problems -join ', ')
    return (New-Check 'add_containers' $false $detail $facts)
}

function Test-UserListed {
    # Text is the output of quser.exe. A disconnected session is listed too and counts as signed in.
    [CmdletBinding()]
    param([string]$Text, [string]$User)
    $wanted = $User
    if ($wanted.Length -gt 20) { $wanted = $wanted.Substring(0, 20) }
    foreach ($line in ($Text -split "`r?`n")) {
        $clean = $line.TrimStart(' >'.ToCharArray()) + ' '
        if ($clean.StartsWith($wanted + ' ', [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
    }
    return $false
}

function Test-DeployRunning {
    # Paths of all Runner.Worker processes; an empty text means the path could not be read.
    # The runner of the other project has its own folder and does not count.
    [CmdletBinding()]
    param([string[]]$Paths)
    $unknown = $false
    foreach ($path in $Paths) {
        if ([string]::IsNullOrEmpty($path)) { $unknown = $true; continue }
        if ($path.StartsWith('C:\actions-runner\', [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
    }
    if ($unknown) { return $null }
    return $false
}

# ---------------------------------------------------------------- memory of the guard between runs

function New-AlertEntry {
    return @{
        fails = 0; oks = 0; open = $false; addDown = $false; reminders = 0
        failingSince = ''; okSince = ''; notifiedAt = ''; detail = ''
    }
}

function New-GuardState {
    return @{
        version     = 1
        alerts      = @{}
        repair      = @{ attempts = @(); urgentSent = $false }
        containers  = @{ stopped = @{}; starts = @() }
        memory      = @{ highRuns = 0; releasedAt = '' }
        heartbeatAt = ''
        notes       = @{}
    }
}

function ConvertTo-IsoOrEmpty {
    [CmdletBinding()]
    param($Value)
    $time = ConvertTo-Time $Value
    if ($null -eq $time) { return '' }
    return (Format-Iso $time)
}

function ConvertTo-GuardState {
    # Builds a valid state from whatever the file held. Parts that make no sense are left out.
    [CmdletBinding()]
    param($Data)
    $state = New-GuardState
    $alerts = Get-Field $Data 'alerts'
    if ($alerts -is [System.Collections.IDictionary]) {
        foreach ($item in $alerts.GetEnumerator()) {
            $saved = $item.Value
            if ($saved -isnot [System.Collections.IDictionary]) { continue }
            $entry = New-AlertEntry
            foreach ($name in @('fails', 'oks', 'reminders')) { $entry[$name] = ConvertTo-Count (Get-Field $saved $name) }
            foreach ($name in @('open', 'addDown')) { $entry[$name] = ((Get-Field $saved $name $false) -eq $true) }
            foreach ($name in @('failingSince', 'okSince', 'notifiedAt')) {
                $entry[$name] = ConvertTo-IsoOrEmpty (Get-Field $saved $name)
            }
            $entry['detail'] = ConvertTo-SafeText (Get-Field $saved 'detail')
            $state['alerts'][$item.Key] = $entry
        }
    }

    $repair = Get-Field $Data 'repair'
    $state['repair']['attempts'] = @(foreach ($value in @(Get-Field $repair 'attempts')) {
        $iso = ConvertTo-IsoOrEmpty $value
        if ($iso -ne '') { $iso }
    })
    $state['repair']['urgentSent'] = ((Get-Field $repair 'urgentSent' $false) -eq $true)

    $containers = Get-Field $Data 'containers'
    $state['containers']['starts'] = @(foreach ($value in @(Get-Field $containers 'starts')) {
        $iso = ConvertTo-IsoOrEmpty $value
        if ($iso -ne '') { $iso }
    })
    $stopped = Get-Field $containers 'stopped'
    if ($stopped -is [System.Collections.IDictionary]) {
        foreach ($item in $stopped.GetEnumerator()) {
            $state['containers']['stopped'][$item.Key] = ConvertTo-Count $item.Value
        }
    }

    $memory = Get-Field $Data 'memory'
    $state['memory']['highRuns'] = ConvertTo-Count (Get-Field $memory 'highRuns')
    $state['memory']['releasedAt'] = ConvertTo-IsoOrEmpty (Get-Field $memory 'releasedAt')
    $state['heartbeatAt'] = ConvertTo-IsoOrEmpty (Get-Field $Data 'heartbeatAt')

    $notes = Get-Field $Data 'notes'
    if ($notes -is [System.Collections.IDictionary]) {
        foreach ($item in $notes.GetEnumerator()) { $state['notes'][$item.Key] = ConvertTo-SafeText $item.Value 2000 }
    }
    return $state
}

# ---------------------------------------------------------------- when an alert opens and closes

function Get-AlertThreshold {
    # How many failures in a row open the alert. One run is one minute.
    [CmdletBinding()]
    param([string]$Id)
    $limits = @{ add_containers = 5; boxes_online = 10; dialysis_task = 10; dialysis_quiet = 1; backup_age = 1; backup_offsite = 1 }
    if ($limits.ContainsKey($Id)) { return $limits[$Id] }
    return 3
}

function Get-FailCount {
    [CmdletBinding()]
    param([hashtable]$Alerts, [string]$Id)
    if (-not $Alerts.ContainsKey($Id)) { return 0 }
    return [int]$Alerts[$Id]['fails']
}

function Test-ReminderDue {
    # First after 3 hours, then every 6 hours. A lost or future time counts as due, so that a
    # changed clock cannot silence an open problem.
    [CmdletBinding()]
    param([hashtable]$Entry, [DateTimeOffset]$Now)
    $age = Get-MinutesBetween $Entry['notifiedAt'] $Now
    if (($null -eq $age) -or ($age -lt -5)) { return $true }
    if ($Entry['reminders'] -eq 0) { return ($age -ge 180) }
    return ($age -ge 360)
}

function Update-AlertState {
    # Counts the results and says which alerts open, get worse, need a reminder or close.
    # Unknown results change nothing. Silenced (maintenance): nothing is told, new problems are
    # not counted, and the good news about an older alert waits until the maintenance is over.
    [CmdletBinding()]
    param([hashtable]$State, [object[]]$Checks, [bool]$Silenced, [DateTimeOffset]$Now)

    $next = ConvertTo-PlainData $State
    $stamp = Format-Iso $Now
    $alerts = @{}
    foreach ($check in $Checks) {
        $id = $check['id']
        $entry = New-AlertEntry
        if ($next['alerts'].ContainsKey($id)) { $entry = $next['alerts'][$id] }
        if ($check['ok'] -eq $true) {
            if ($entry['oks'] -eq 0) { $entry['okSince'] = $stamp }
            $entry['oks'] = $entry['oks'] + 1
            $entry['fails'] = 0
            if (-not $entry['open']) { $entry['failingSince'] = '' }
        }
        elseif ($check['ok'] -eq $false) {
            if (($entry['fails'] -eq 0) -and (-not $entry['open'])) { $entry['failingSince'] = $stamp }
            $entry['fails'] = $entry['fails'] + 1
            $entry['oks'] = 0
            $entry['okSince'] = ''
            $entry['detail'] = $check['detail']
        }
        $alerts[$id] = $entry
    }
    $next['alerts'] = $alerts

    $closing = @{}
    foreach ($id in @($alerts.Keys)) {
        $closing[$id] = ($alerts[$id]['open'] -and ($alerts[$id]['oks'] -ge 2))
    }

    # While the cause has a problem, its effects are not told as well.
    $causes = @{
        add_api = 'docker_engine'; add_web = 'docker_engine'; add_containers = 'docker_engine'
        user_session = 'docker_engine'; memory_warn = 'memory_critical'
    }
    $map = Get-CheckMap $Checks
    $addDownNow = ($map.ContainsKey('add_api') -and ($map['add_api']['ok'] -eq $false))
    $addWorksNow = ($map.ContainsKey('add_api') -and ($map['add_api']['ok'] -eq $true))
    $events = New-Object System.Collections.ArrayList

    foreach ($check in $Checks) {
        $id = $check['id']
        $entry = $alerts[$id]
        if ($Silenced) {
            if (-not $entry['open']) { $entry['fails'] = 0; $entry['failingSince'] = '' }
            continue
        }

        $held = $false
        if ($causes.ContainsKey($id) -and $alerts.ContainsKey($causes[$id])) {
            $cause = $causes[$id]
            if ($closing[$cause]) {
                # The cause is over. Its effects get fresh tries before they are told.
                if ((-not $entry['open']) -and ($entry['fails'] -gt 1)) { $entry['fails'] = 1 }
            }
            elseif ($alerts[$cause]['open'] -or ($map[$cause]['ok'] -eq $false)) {
                # Not while the cause is only unknown: its effects could then stay untold for good.
                $held = $true
                # What the Docker message did not say is told: the web page stopped although "ADD still
                # works", or the user signed out after that message.
                if (($id -eq 'add_web') -and $addWorksNow -and (-not $alerts[$cause]['addDown']) -and ($map[$cause]['ok'] -ne $true)) { $held = $false }
                if ($id -eq 'user_session') {
                    $gap = Get-MinutesBetween $alerts[$cause]['notifiedAt'] $entry['failingSince']
                    if (($null -ne $gap) -and ($gap -gt 0)) { $held = $false }
                }
            }
        }

        $type = ''
        if ($closing[$id]) { $type = 'close' }
        elseif ($entry['open']) {
            $addTold = ($entry['addDown'] -or ($id -ne 'docker_engine'))
            # A reminder needs the numbers of this run, so it waits while the result is unknown. Docker is
            # the exception: docker.exe that cannot even start any more is a part of that problem.
            $sure = (($check['ok'] -eq $false) -or (($id -eq 'docker_engine') -and ($null -eq $check['ok'])))
            if ((-not $addTold) -and $addDownNow -and ($entry['fails'] -gt 0) -and ((Get-FailCount $alerts 'add_api') -ge 3)) { $type = 'worse' }
            elseif ((-not $held) -and $sure -and (Test-ReminderDue $entry $Now)) { $type = 'remind' }
        }
        elseif ((-not $held) -and ($check['ok'] -eq $false) -and ($entry['fails'] -ge (Get-AlertThreshold $id))) { $type = 'open' }
        if ($type -eq '') { continue }

        if (($id -eq 'docker_engine') -and ($type -ne 'close')) {
            # What people were told last. After "ADD still works" a new stop of ADD is news again.
            if ($addDownNow) { $entry['addDown'] = $true }
            elseif ($addWorksNow) { $entry['addDown'] = $false }
        }
        $since = $entry['failingSince']
        # From now on the messages are about ADD, and ADD stopped later than Docker.
        if ($type -eq 'worse') { $since = $alerts['add_api']['failingSince'] }
        if ($since -eq '') { $since = $stamp }
        $until = $entry['okSince']
        if ($until -eq '') { $until = $stamp }
        [void]$events.Add(@{ type = $type; id = $id; since = $since; until = $until; addDown = $entry['addDown'] })

        if ($type -eq 'close') {
            $fresh = New-AlertEntry
            $fresh['oks'] = $entry['oks']
            $fresh['okSince'] = $entry['okSince']
            $alerts[$id] = $fresh
            if ($id -eq 'docker_engine') { $next['repair']['urgentSent'] = $false }
        }
        else {
            $entry['open'] = $true
            $entry['failingSince'] = $since
            $entry['notifiedAt'] = $stamp
            if ($type -eq 'remind') { $entry['reminders'] = $entry['reminders'] + 1 } else { $entry['reminders'] = 0 }
        }
    }
    return @{ state = $next; events = $events.ToArray() }
}

# ---------------------------------------------------------------- what the guard may do by itself

function Get-RecentTimes {
    # The times of the last hours, oldest first. Broken and future times are left out.
    [CmdletBinding()]
    param($Times, [DateTimeOffset]$Now, [double]$Hours)
    $recent = @(foreach ($value in @($Times)) {
        $age = Get-MinutesBetween $value $Now
        if (($null -ne $age) -and ($age -ge -2) -and ($age -lt ($Hours * 60))) { ConvertTo-Time $value }
    })
    $recent | Sort-Object -Property UtcTicks
}

function Get-RepairDecision {
    # action: none, start, or urgent (the tries are used up and a person is needed).
    # A try stays "in progress" for 15 minutes unless the repair reported a failure before that.
    [CmdletBinding()]
    param(
        [hashtable]$Alerts, [hashtable]$Repair, [bool]$AutoRepair, $SignedIn, [bool]$Maintenance,
        $UptimeMinutes, [bool]$TaskRunning, [hashtable]$LastResult, [DateTimeOffset]$Now
    )
    $tries = @(Get-RecentTimes $Repair['attempts'] $Now 6)
    $decision = @{ action = 'none'; reason = 'not_needed'; tries = $tries.Count; nextTry = '' }
    $engineFails = Get-FailCount $Alerts 'docker_engine'
    if ($engineFails -eq 0) { return $decision }

    $sinceLast = $null
    if ($tries.Count -gt 0) { $sinceLast = Get-MinutesBetween $tries[-1] $Now }

    if ($Maintenance) { $decision['reason'] = 'maintenance' }
    elseif ($SignedIn -eq $false) { $decision['reason'] = 'not_signed_in' }
    elseif (-not $AutoRepair) { $decision['reason'] = 'switched_off' }
    elseif ($SignedIn -ne $true) { $decision['reason'] = 'sign_in_unknown' }
    elseif (($engineFails -lt 3) -or ((Get-FailCount $Alerts 'add_api') -lt 3)) { $decision['reason'] = 'waiting' }
    elseif (($null -eq $UptimeMinutes) -or ($UptimeMinutes -le 10)) { $decision['reason'] = 'fresh_start' }
    elseif ($tries.Count -ge 3) {
        $decision['reason'] = 'limit'
        $decision['nextTry'] = Format-Iso ($tries[0].AddHours(6))
        $over = (($sinceLast -gt 15) -and ((-not $TaskRunning) -or ($sinceLast -gt 30)))
        if (@('engine_failed', 'api_failed', 'error') -contains (Get-Field $LastResult 'outcome' '')) {
            $reported = Get-MinutesBetween $tries[-1] (Get-Field $LastResult 'finishedAt')
            if (($null -ne $reported) -and ($reported -ge 0)) { $over = $true }
        }
        if ($over -and (-not $Repair['urgentSent'])) { $decision['action'] = 'urgent' }
    }
    elseif (($null -ne $sinceLast) -and ($sinceLast -le 15)) { $decision['reason'] = 'cooldown' }
    elseif ($TaskRunning -and ($null -ne $sinceLast) -and ($sinceLast -le 30)) { $decision['reason'] = 'running' }
    else {
        $decision['action'] = 'start'
        $decision['reason'] = 'start'
    }
    return $decision
}

function Test-ContainerName {
    # The name becomes a part of a command line, so nothing unusual gets through.
    [CmdletBinding()]
    param([string]$Name)
    return ($Name -match '^[A-Za-z0-9][A-Za-z0-9_.-]*$')
}

function Update-StoppedCount {
    # For each stopped ADD container: how many runs in a row it was seen like that.
    [CmdletBinding()]
    param([hashtable]$Stopped, $Containers, $EngineOk, [bool]$Maintenance)
    $next = @{}
    if ($Maintenance -or ($EngineOk -ne $true)) { return $next }
    if ($null -eq $Containers) { return (ConvertTo-PlainData $Stopped) }
    foreach ($container in @($Containers)) {
        if (@('exited', 'created') -notcontains $container['state']) { continue }
        $name = $container['name']
        # An update that was cut off can leave a half-made copy with a code before its name. Started, it
        # would work beside the real one, so it is only reported.
        if ($name -match '^[0-9a-f]{12}_') { continue }
        $next[$name] = 1
        if ($Stopped.ContainsKey($name)) { $next[$name] = 1 + $Stopped[$name] }
    }
    return $next
}

function Get-ContainerStartDecision {
    # DeployRunning: $null means it could not be found out; then nothing is started.
    [CmdletBinding()]
    param([hashtable]$Stopped, $Starts, $EngineOk, [bool]$Maintenance, $DeployRunning, [DateTimeOffset]$Now)
    $decision = @{ action = 'none'; reason = 'not_needed'; names = @() }
    $names = @(foreach ($entry in $Stopped.GetEnumerator()) {
        if (($entry.Value -ge 5) -and (Test-ContainerName $entry.Key)) { $entry.Key }
    })
    if ($names.Count -eq 0) { return $decision }

    $recent = @(Get-RecentTimes $Starts $Now 6)
    $sinceLast = $null
    if ($recent.Count -gt 0) { $sinceLast = Get-MinutesBetween $recent[-1] $Now }

    if ($Maintenance) { $decision['reason'] = 'maintenance' }
    elseif ($EngineOk -ne $true) { $decision['reason'] = 'docker_not_ready' }
    elseif ($DeployRunning -ne $false) { $decision['reason'] = 'update_running' }
    elseif ($recent.Count -ge 3) { $decision['reason'] = 'limit' }
    elseif (($null -ne $sinceLast) -and ($sinceLast -lt 15)) { $decision['reason'] = 'cooldown' }
    else {
        # The database and its helper first, the parts that need them after that.
        $first = @($names | Where-Object { $_ -match '-(postgres|redis)-' } | Sort-Object)
        $later = @($names | Where-Object { $_ -notmatch '-(postgres|redis)-' } | Sort-Object)
        $decision['action'] = 'start'
        $decision['reason'] = 'start'
        $decision['names'] = $first + $later
    }
    return $decision
}

function Get-MemoryReleaseDecision {
    [CmdletBinding()]
    param([int]$HighRuns, $EngineOk, [string]$PostgresName, [bool]$Maintenance, $ReleasedAt, [DateTimeOffset]$Now)
    $decision = @{ action = 'none'; reason = 'not_needed'; container = $PostgresName }
    if ($HighRuns -lt 2) { return $decision }
    $age = Get-MinutesBetween $ReleasedAt $Now
    if ($Maintenance) { $decision['reason'] = 'maintenance' }
    elseif (($EngineOk -ne $true) -or ($PostgresName -eq '')) { $decision['reason'] = 'docker_not_ready' }
    elseif (($null -ne $age) -and ($age -ge -2) -and ($age -lt 30)) { $decision['reason'] = 'cooldown' }
    else {
        $decision['action'] = 'release'
        $decision['reason'] = 'release'
    }
    return $decision
}

function Get-RunPlan {
    # Everything one run decides. The new state already holds the tries that are about to happen,
    # so that a crash in the middle of an action can never lead to endless tries.
    # Facts: uptimeMinutes, deployRunning, repairRunning, repairResult.
    [CmdletBinding()]
    param(
        [hashtable]$State, [object[]]$Checks, [hashtable]$Config, [hashtable]$Maintenance,
        [hashtable]$Facts, [DateTimeOffset]$Now
    )
    $silenced = ($Maintenance['active'] -eq $true)
    $stamp = Format-Iso $Now
    $map = Get-CheckMap $Checks
    $update = Update-AlertState -State $State -Checks $Checks -Silenced $silenced -Now $Now
    $next = $update['state']
    $engineOk = $map['docker_engine']['ok']

    $repair = Get-RepairDecision -Alerts $next['alerts'] -Repair $next['repair'] -AutoRepair $Config['autoRepair'] `
        -SignedIn $map['user_session']['ok'] -Maintenance $silenced -UptimeMinutes $Facts['uptimeMinutes'] `
        -TaskRunning ($Facts['repairRunning'] -eq $true) -LastResult $Facts['repairResult'] -Now $Now
    $tries = @(Get-RecentTimes $next['repair']['attempts'] $Now 6 | ForEach-Object { Format-Iso $_ })
    if ($repair['action'] -eq 'start') { $tries += $stamp }
    $next['repair']['attempts'] = $tries

    $list = $map['add_containers']['facts']['containers']
    $stopped = Update-StoppedCount -Stopped $next['containers']['stopped'] -Containers $list `
        -EngineOk $engineOk -Maintenance $silenced
    $next['containers']['stopped'] = $stopped
    $containers = Get-ContainerStartDecision -Stopped $stopped -Starts $next['containers']['starts'] `
        -EngineOk $engineOk -Maintenance $silenced -DeployRunning $Facts['deployRunning'] -Now $Now
    $starts = @(Get-RecentTimes $next['containers']['starts'] $Now 6 | ForEach-Object { Format-Iso $_ })
    if ($containers['action'] -eq 'start') { $starts += $stamp }
    $next['containers']['starts'] = $starts

    $memoryFacts = $map['memory_warn']['facts']
    if ($memoryFacts.ContainsKey('percent')) {
        if ($memoryFacts['percent'] -ge $Config['memoryReleasePercent']) {
            $next['memory']['highRuns'] = $next['memory']['highRuns'] + 1
        }
        else { $next['memory']['highRuns'] = 0 }
    }
    $postgres = ''
    foreach ($container in @($list)) {
        if (($null -eq $container) -or ($container['service'] -ne 'postgres') -or ($container['state'] -ne 'running')) { continue }
        if (Test-ContainerName $container['name']) { $postgres = $container['name'] }
    }
    $memory = Get-MemoryReleaseDecision -HighRuns $next['memory']['highRuns'] -EngineOk $engineOk `
        -PostgresName $postgres -Maintenance $silenced -ReleasedAt $next['memory']['releasedAt'] -Now $Now
    if ($memory['action'] -eq 'release') { $next['memory']['releasedAt'] = $stamp }

    return @{ state = $next; events = $update['events']; repair = $repair; containers = $containers; memory = $memory }
}

# ---------------------------------------------------------------- messages for the owner

function Get-SignInText {
    [CmdletBinding()]
    param([string]$User)
    return ('Please sign in to the server (10.10.30.30) as {0}.' -f $User)
}

function Get-UrgentText {
    # The automatic repair has used up its tries.
    [CmdletBinding()]
    param([string]$Since, [hashtable]$Context)
    $results = @{
        engine_failed = ' In the last try Docker did not start again.'
        api_failed    = ' In the last try Docker started again, but ADD did not answer.'
        error         = ' The last try stopped with an error.'
    }
    $last = ''
    if ($results.ContainsKey($Context['lastOutcome'])) { $last = $results[$Context['lastOutcome']] }
    return @{
        subject = 'URGENT: ADD is down and a person is needed'
        wrong   = ('The attendance dashboard (ADD) has been down since {0}, because Docker, the program that runs ADD, stopped on the server. The automatic repair ran {1} in the last 6 hours, and ADD is down again or still down.{2}' -f (Format-When $Since), (Format-Count $Context['tries'] 'time'), $last)
        doing   = ('It has stopped trying for now, because more tries would not help. It tries again after {0} if nobody has fixed it by then.' -f (Format-When $Context['nextTry']))
        todo    = ('Please act now. {0} Start the program Docker Desktop and wait 5 minutes. If ADD still does not open, call the person who looks after the server. Do not restart the server without asking, because the dialysis job runs there too.' -f (Get-SignInText $Context['user']))
    }
}

function Get-DockerText {
    # One message for a Docker failure: it also covers ADD, its web page and its parts.
    [CmdletBinding()]
    param([string]$Since, [bool]$AddDown, [hashtable]$Context)
    $when = Format-When $Since
    $signIn = Get-SignInText $Context['user']
    if (-not $AddDown) {
        $subject = 'Docker does not answer on the server'
        $state = 'The guard could not check if ADD itself still works.'
        if ($Context['addOk'] -eq $true) {
            $subject += ', ADD still works'
            $state = 'ADD itself still works.'
        }
        return @{
            subject = $subject
            wrong   = ('Docker, the program that runs the attendance dashboard (ADD), has not answered since {0}. {1}' -f $when, $state)
            doing   = 'It keeps checking every minute. It repairs Docker only when ADD stops too, because a repair stops ADD for a few minutes.'
            todo    = 'Nothing for now. You get a new message if ADD stops.'
        }
    }
    $text = @{
        subject = 'ADD is down: Docker stopped on the server'
        wrong   = ('The attendance dashboard (ADD) has been down since {0}, because Docker, the program that runs ADD, stopped on the server.' -f $when)
        doing   = 'It starts an automatic repair in a few minutes if Docker does not come back by itself.'
        todo    = 'Nothing for now. You get a message when ADD works again, or if a person is needed.'
    }
    switch ($Context['repair']) {
        'started' {
            $text['subject'] = 'ADD is down, the automatic repair has started'
            $text['doing'] = 'The automatic repair has started. It usually takes 2 to 5 minutes.'
        }
        'cooldown' { $text['doing'] = 'An automatic repair ran a short time ago. If it did not help, the guard tries again within 15 minutes.' }
        'running' { $text['doing'] = 'The automatic repair is still working.' }
        'start_failed' {
            $text['doing'] = 'The automatic repair could not be started. The guard tries again in 15 minutes.'
            $text['todo'] = '{0} Then start the program Docker Desktop and wait 5 minutes.' -f $signIn
        }
        'not_signed_in' {
            $text['subject'] = 'ADD is down: please sign in to the server as {0}' -f $Context['user']
            $text['doing'] = 'It cannot repair this alone. Docker runs only while the Windows user {0} is signed in, and this user is not signed in now.' -f $Context['user']
            $text['todo'] = '{0} Docker and ADD then start by themselves in about 5 minutes. When you leave, just close the remote window and do not sign out.' -f $signIn
        }
        'sign_in_unknown' {
            $text['doing'] = 'It could not find out if the Windows user {0} is signed in, so it did not start a repair.' -f $Context['user']
            $text['todo'] = '{0} If ADD does not come back in 5 minutes, start the program Docker Desktop.' -f $signIn
        }
        'switched_off' {
            $text['doing'] = 'The automatic repair is switched off, so the guard only watches.'
            $text['todo'] = '{0} Then start the program Docker Desktop and wait 5 minutes.' -f $signIn
        }
    }
    return $text
}

function Get-ProblemText {
    # What is wrong, what the guard does about it and what a person must do.
    [CmdletBinding()]
    param([string]$Id, [string]$Since, [hashtable]$Facts, [hashtable]$Context)
    $when = Format-When $Since
    $user = $Context['user']
    $signIn = Get-SignInText $user
    $onlyWatch = 'It only watches this and tells you when it is good again.'
    $call = 'If you get no message within 15 minutes that it works again, call the person who looks after ADD.'

    if ($Id -like 'disk_*') {
        $drive = $Facts['drive']
        if (-not $Facts.ContainsKey('freeGB')) {
            return @{
                subject = 'Disk {0} is missing on the server' -f $drive
                wrong   = 'The server has not been able to find its disk {0} since {1}.' -f $drive, $when
                doing   = $onlyWatch
                todo    = 'Please call the person who looks after the server.'
            }
        }
        return @{
            subject = 'Disk {0} on the server is getting full, {1} GB free' -f $drive, $Facts['freeGB']
            wrong   = 'Disk {0} on the server has only {1} GB free. It has been below the limit of {2} GB since {3}.' -f $drive, $Facts['freeGB'], $Facts['warnGB'], $when
            doing   = 'It only watches this. It never deletes your files.'
            todo    = 'Please free some space on disk {0}, or ask the person who looks after the server.' -f $drive
        }
    }

    switch ($Id) {
        'add_api' {
            $wrong = 'The attendance dashboard (ADD) has not answered since {0}.' -f $when
            if ($Context['dockerOk'] -eq $true) { $wrong += ' Docker, the program that runs ADD, is working.' }
            $doing = 'It checks every minute. ADD normally restarts a broken part by itself, and the guard starts parts that stay stopped.'
            if ($Context['deployRunning'] -eq $true) { $doing = 'It checks every minute. An ADD update is running right now, so a short stop can be normal.' }
            return @{ subject = 'ADD does not answer'; wrong = $wrong; doing = $doing; todo = $call }
        }
        'add_web' {
            return @{
                subject = 'The ADD web page does not open'
                wrong   = 'The web page of the attendance dashboard (ADD) has not opened since {0}.' -f $when
                doing   = 'It checks every minute. ADD normally restarts a broken part by itself.'
                todo    = $call
            }
        }
        'add_containers' {
            if ((Get-Field $Facts 'count' 0) -eq 0) {
                return @{
                    subject = 'The parts of ADD are missing on the server'
                    wrong   = 'Docker has been running without any part of the attendance dashboard (ADD) since {0}. This happens when another Windows user starts Docker on the server.' -f $when
                    doing   = 'It cannot repair this alone.'
                    todo    = '{0} Check who started Docker Desktop. It must run only under {1}.' -f $signIn, $user
                }
            }
            $doing = 'It starts stopped parts again after 5 minutes, and ADD restarts broken parts by itself.'
            if ($Context['containerStart'] -eq $true) { $doing = 'It is starting the stopped parts again now.' }
            elseif ($Context['deployRunning'] -eq $true) { $doing = 'It waits, because an ADD update is running right now and this can be normal.' }
            return @{
                subject = 'A part of ADD is not working'
                wrong   = 'Since {0} not all parts of the attendance dashboard (ADD) are working: {1}.' -f $when, (@($Facts['problems']) -join ', ')
                doing   = $doing
                todo    = $call
            }
        }
        'memory_warn' {
            return @{
                subject = 'Server memory is getting full, {0} used' -f $Facts['percentText']
                wrong   = 'The server uses {0} of {1} GB of its memory ({2}). It has been high since {3}.' -f $Facts['usedGB'], $Facts['totalGB'], $Facts['percentText'], $when
                doing   = 'At {0}% it frees memory that Docker holds but does not need. This does not stop ADD.' -f $Context['releasePercent']
                todo    = 'No hurry. Close programs on the server that nobody needs. Do not stop the dialysis job and do not restart the server.'
            }
        }
        'memory_critical' {
            return @{
                subject = 'Server memory is almost full, {0} used' -f $Facts['percentText']
                wrong   = 'The server uses {0} of {1} GB of its memory ({2}). It has been almost full since {3}. When it is full, ADD and other programs can stop, as on 22 December 2026.' -f $Facts['usedGB'], $Facts['totalGB'], $Facts['percentText'], $when
                doing   = 'It frees memory that Docker holds but does not need, at most every 30 minutes. This does not stop ADD.'
                todo    = 'Please act soon. {0} Close big programs that nobody needs. Do not stop the dialysis job and do not restart the server.' -f $signIn
            }
        }
        'dialysis_task' {
            $todo = '{0} Check the dialysis job.' -f $signIn
            if ($Context['signedIn'] -eq $false) {
                $todo = '{0} The dialysis job runs only while this user is signed in, and this user is not signed in now.' -f $signIn
            }
            return @{
                subject = 'The dialysis job is not running'
                wrong   = 'The dialysis job on the server has not been running since {0}.' -f $when
                doing   = 'It only watches this job and never touches it. Windows normally starts it again within 5 minutes.'
                todo    = $todo
            }
        }
        'dialysis_quiet' {
            return @{
                subject = 'The dialysis job has gone quiet'
                wrong   = 'The dialysis job on the server has shown no sign of work for {0}. The last one was at {1}.' -f (Format-Duration (Get-Field $Facts 'minutes' 0)), (Format-When (Get-Field $Facts 'lastWrite'))
                doing   = 'It only watches this job and never touches it.'
                todo    = '{0} Check that the dialysis job is still working.' -f $signIn
            }
        }
        'backup_age' {
            $wrong = 'There is no good backup of the attendance dashboard (ADD) yet.'
            if ($Facts.ContainsKey('lastSuccess')) {
                $wrong = 'The last good backup of the attendance dashboard (ADD) is from {0}, {1} ago. It should never be older than {2} hours.' -f (Format-When $Facts['lastSuccess']), (Format-Duration $Facts['ageMinutes']), $Facts['maxAgeHours']
            }
            return @{
                subject = 'The ADD backup is too old'
                wrong   = $wrong
                doing   = 'The backup runs again by itself every night, and the guard tells you when it has worked.'
                todo    = 'ADD itself works. If there is no good news by tomorrow morning, ask the person who looks after ADD to check the backup.'
            }
        }
        'boxes_online' {
            return @{
                subject = 'Most attendance boxes cannot reach ADD'
                wrong   = 'Only {0} of {1} attendance boxes are connected to ADD. It has been like this since {2}. ADD itself works on the server, so the cause is probably the internet line of the server, the firewall, or the security certificate of the ADD address.' -f (Get-Field $Facts 'connected' '?'), (Get-Field $Facts 'total' '?'), $when
                doing   = 'It only watches this. The boxes keep their records and send them when they reach ADD again.'
                todo    = 'Ask the network team to check now that the internet line of the server works and that the firewall lets the boxes in.'
            }
        }
        'backup_offsite' {
            $wrong = 'There is no copy of the ADD backup on the second computer yet.'
            if ($Facts.ContainsKey('lastSuccess')) {
                $wrong = 'The last copy of the ADD backup on the second computer is from {0}, {1} ago.' -f (Format-When $Facts['lastSuccess']), (Format-Duration $Facts['ageMinutes'])
            }
            return @{
                subject = 'The second copy of the ADD backup is too old'
                wrong   = $wrong + ' The backup on the server itself is watched separately.'
                doing   = 'The copy is tried again by itself every night, and the guard tells you when it has worked.'
                todo    = 'ADD itself works. Check that the second computer ({0}) is switched on and has free space, and that the password of its Windows user was not changed.' -f $Context['offsiteHost']
            }
        }
        'user_session' {
            return @{
                subject = '{0} is not signed in on the server' -f $user
                wrong   = 'The Windows user {0} has not been signed in on the server since {1}. ADD and the dialysis job run only while this user is signed in.' -f $user, $when
                doing   = 'It cannot sign in for you. It keeps checking every minute.'
                todo    = '{0} When you leave, just close the remote window and do not sign out.' -f $signIn
            }
        }
    }
    return @{
        subject = 'Problem on the server: {0}' -f (Get-CheckName $Id)
        wrong   = 'There has been a problem with this since {0}: {1}.' -f $when, (Get-CheckName $Id)
        doing   = $onlyWatch
        todo    = 'Please tell the person who looks after the server.'
    }
}

function Get-RecoveryText {
    [CmdletBinding()]
    param([string]$Id, [bool]$AddDown, [hashtable]$Facts, [hashtable]$Context)
    if ($Id -like 'disk_*') {
        return @{
            subject = 'Disk {0} on the server has enough space again' -f $Facts['drive']
            good    = 'Disk {0} on the server has enough space again, {1} GB free.' -f $Facts['drive'], (Get-Field $Facts 'freeGB' '?')
        }
    }
    if ($Id -eq 'docker_engine') {
        if (-not $AddDown) {
            return @{ subject = 'Docker answers again on the server'; good = 'Docker, the program that runs ADD, answers again on the server.' }
        }
        if ($Context['addOk'] -ne $true) {
            return @{
                subject = 'Docker is running again, ADD is still starting'
                good    = 'Docker is running again on the server. ADD does not answer yet and may need a few more minutes. If it does not come back, you get a new message.'
            }
        }
        $good = 'The attendance dashboard (ADD) is working again.'
        if ($Context['repairRan']) { $good += ' The automatic repair started Docker again.' }
        return @{ subject = 'ADD is working again'; good = $good }
    }
    $lines = @{
        add_api         = @('ADD is working again', 'The attendance dashboard (ADD) answers again.')
        add_web         = @('The ADD web page opens again', 'The web page of the attendance dashboard (ADD) opens again.')
        add_containers  = @('All parts of ADD are working again', 'All parts of the attendance dashboard (ADD) are working again.')
        memory_warn     = @('Server memory is back to normal', 'The memory of the server is back to normal.')
        memory_critical = @('Server memory is no longer almost full', 'The memory of the server is no longer almost full.')
        dialysis_task   = @('The dialysis job is running again', 'The dialysis job on the server is running again.')
        dialysis_quiet  = @('The dialysis job is working again', 'The dialysis job on the server shows signs of work again.')
        backup_age      = @('There is a new good ADD backup', 'There is a new good backup of the attendance dashboard (ADD).')
        backup_offsite  = @('The second copy of the ADD backup is fresh again', 'There is a new copy of the ADD backup on the second computer.')
        boxes_online    = @('The attendance boxes reach ADD again', 'The attendance boxes are connected to ADD again.')
        user_session    = @(('{0} is signed in again' -f $Context['user']), ('The Windows user {0} is signed in on the server again.' -f $Context['user']))
    }
    if ($lines.ContainsKey($Id)) {
        $good = $lines[$Id][1]
        if (($Id -like 'memory_*') -and $Facts.ContainsKey('percentText')) { $good += ' It is now {0} used.' -f $Facts['percentText'] }
        return @{ subject = $lines[$Id][0]; good = $good }
    }
    return @{ subject = 'Good again: {0}' -f (Get-CheckName $Id); good = 'This is good again: {0}.' -f (Get-CheckName $Id) }
}

function Test-RepairRan {
    # Was there an automatic repair since this problem began?
    [CmdletBinding()]
    param($Attempts, [string]$Since)
    foreach ($attempt in @($Attempts)) {
        $gap = Get-MinutesBetween $Since $attempt
        if (($null -ne $gap) -and ($gap -ge 0)) { return $true }
    }
    return $false
}

function New-GuardMessage {
    [CmdletBinding()]
    param([string]$Kind, [string]$Id, [string]$Subject, [string[]]$Paragraphs)
    $body = @($Paragraphs | Where-Object { -not [string]::IsNullOrEmpty($_) }) -join "`n`n"
    return @{ kind = $Kind; id = $Id; subject = $Subject; body = $body }
}

function Get-RunMessages {
    # Turns the events of a run into messages. RepairStart: '' when no repair was started in this
    # run, else 'started' or 'start_failed'. Gives the messages and the new value of urgentSent.
    [CmdletBinding()]
    param(
        [hashtable]$Plan, [object[]]$Checks, [hashtable]$Config, [hashtable]$Facts,
        [string]$RepairStart, [DateTimeOffset]$Now
    )
    $map = Get-CheckMap $Checks
    $decision = $Plan['repair']
    $reason = $decision['reason']
    if ($RepairStart -ne '') { $reason = $RepairStart }
    $context = @{
        user           = $Config['dockerUser']
        signedIn       = $map['user_session']['ok']
        dockerOk       = $map['docker_engine']['ok']
        addOk          = $map['add_api']['ok']
        repair         = $reason
        tries          = $decision['tries']
        nextTry        = $decision['nextTry']
        lastOutcome    = [string](Get-Field $Facts['repairResult'] 'outcome' '')
        deployRunning  = $Facts['deployRunning']
        containerStart = ($Plan['containers']['action'] -eq 'start')
        releasePercent = $Config['memoryReleasePercent']
        offsiteHost    = @($Config['backup']['offsiteDir'].TrimStart('\') -split '\\')[0]
    }
    $urgentSent = ($Plan['state']['repair']['urgentSent'] -eq $true)
    $messages = New-Object System.Collections.ArrayList

    foreach ($news in $Plan['events']) {
        $id = $news['id']
        $numbers = $map[$id]['facts']
        if ($news['type'] -eq 'close') {
            # A repair that changed nothing or failed did not bring Docker back.
            $context['repairRan'] = ((Test-RepairRan $Plan['state']['repair']['attempts'] $news['since']) -and
                (@('not_needed', 'engine_failed', 'error') -notcontains $context['lastOutcome']))
            $text = Get-RecoveryText -Id $id -AddDown $news['addDown'] -Facts $numbers -Context $context
            $lasted = 'It lasted {0}, from {1} to {2}.' -f (Format-Duration (Get-MinutesBetween $news['since'] $news['until'])), (Format-When $news['since']), (Format-When $news['until'])
            [void]$messages.Add((New-GuardMessage 'recovery' $id $text['subject'] @($text['good'], $lasted, 'Nothing to do.')))
            continue
        }
        # At the time of a reminder ADD may work again, although Docker still does not answer.
        $addDown = ($news['addDown'] -and ($context['addOk'] -ne $true))
        if ($id -ne 'docker_engine') { $text = Get-ProblemText -Id $id -Since $news['since'] -Facts $numbers -Context $context }
        elseif ($addDown -and ($reason -eq 'limit')) {
            # The tries are used up already: one urgent message instead of two.
            $text = Get-UrgentText -Since $news['since'] -Context $context
            $urgentSent = $true
        }
        else { $text = Get-DockerText -Since $news['since'] -AddDown $addDown -Context $context }

        $subject = $text['subject']
        $intro = ''
        if ($news['type'] -eq 'remind') {
            $subject = 'Reminder: ' + $subject
            $intro = 'This problem is still there. It started {0} ago.' -f (Format-Duration (Get-MinutesBetween $news['since'] $Now))
        }
        $paragraphs = @($intro, $text['wrong'], ('What the guard is doing: ' + $text['doing']), ('What you need to do: ' + $text['todo']))
        [void]$messages.Add((New-GuardMessage 'alert' $id $subject $paragraphs))
    }

    if (($decision['action'] -eq 'urgent') -and (-not $urgentSent)) {
        $text = Get-UrgentText -Since $Plan['state']['alerts']['docker_engine']['failingSince'] -Context $context
        $paragraphs = @($text['wrong'], ('What the guard is doing: ' + $text['doing']), ('What you need to do: ' + $text['todo']))
        [void]$messages.Add((New-GuardMessage 'alert' 'docker_repair' $text['subject'] $paragraphs))
        $urgentSent = $true
    }
    return @{ messages = $messages.ToArray(); urgentSent = $urgentSent }
}

function Test-HeartbeatDue {
    # Every 5 minutes. The task may start a few seconds early, so a little room is left.
    [CmdletBinding()]
    param($LastAt, [DateTimeOffset]$Now)
    $age = Get-MinutesBetween $LastAt $Now
    return (($null -eq $age) -or ($age -lt -1) -or ($age -ge 4.7))
}

function Get-StatusLine {
    # One line for the heartbeat and the log.
    [CmdletBinding()]
    param([object[]]$Checks, [hashtable]$Maintenance)
    $bad = @($Checks | Where-Object { $_['ok'] -eq $false } | ForEach-Object { Get-CheckName $_['id'] } | Select-Object -Unique)
    $unknown = @($Checks | Where-Object { $null -eq $_['ok'] } | ForEach-Object { Get-CheckName $_['id'] } | Select-Object -Unique)
    $parts = @()
    if ($bad.Count -gt 0) { $parts += ('Problem: {0}.' -f ($bad -join ', ')) } else { $parts += 'No problem found.' }
    if ($unknown.Count -gt 0) { $parts += ('Could not check: {0}.' -f ($unknown -join ', ')) }
    if ($Maintenance['active']) { $parts += ('Maintenance until {0}.' -f (Format-When $Maintenance['until'])) }
    foreach ($check in $Checks) {
        $facts = $check['facts']
        if (($check['id'] -eq 'memory_warn') -and $facts.ContainsKey('percentText')) {
            $parts += ('Memory {0} used.' -f $facts['percentText'])
        }
        elseif (($check['id'] -like 'disk_*') -and $facts.ContainsKey('freeGB')) {
            $parts += ('Disk {0} {1} GB free.' -f $facts['drive'], $facts['freeGB'])
        }
        elseif (($check['id'] -eq 'boxes_online') -and $facts.ContainsKey('connected')) {
            $parts += ('{0} of {1} attendance boxes connected.' -f $facts['connected'], $facts['total'])
        }
        elseif (($check['id'] -eq 'backup_age') -and $facts.ContainsKey('ageMinutes')) {
            $parts += ('Last good ADD backup {0} ago.' -f (Format-Duration $facts['ageMinutes']))
        }
    }
    return ($parts -join ' ')
}

# ---------------------------------------------------------------- queue, old files, repair result

function Get-OutboxPlan {
    # Items: hashtables with name and time. Gives the names to drop (too old) and the names to
    # send now, oldest first.
    [CmdletBinding()]
    param([object[]]$Items, [DateTimeOffset]$Now, [int]$MaxSend = 5, [double]$MaxAgeHours = 48)
    $drop = New-Object System.Collections.ArrayList
    $keep = New-Object System.Collections.ArrayList
    foreach ($item in $Items) {
        $age = Get-MinutesBetween $item['time'] $Now
        if (($null -ne $age) -and ($age -gt ($MaxAgeHours * 60))) { [void]$drop.Add($item['name']) }
        else {
            $ticks = [long]0
            if ($null -ne $age) { $ticks = (ConvertTo-Time $item['time']).UtcTicks }
            [void]$keep.Add((New-Object PSObject -Property @{ Name = $item['name']; Ticks = $ticks }))
        }
    }
    $sorted = @($keep.ToArray() | Sort-Object -Property Ticks, Name | ForEach-Object { $_.Name })
    $send = @($sorted | Select-Object -First $MaxSend)
    return @{ drop = $drop.ToArray(); send = $send; waiting = $sorted.Count }
}

function Get-ExpiredLogNames {
    # Names like guard-2026-12-22.log that are older than the days to keep.
    [CmdletBinding()]
    param([string[]]$Names, [string]$Prefix, [DateTimeOffset]$Now, [int]$KeepDays = 30)
    $culture = [System.Globalization.CultureInfo]::InvariantCulture
    $oldest = $Now.AddDays(-$KeepDays).ToString('yyyy-MM-dd', $culture)
    $pattern = '^' + [regex]::Escape($Prefix) + '-(\d{4}-\d{2}-\d{2})\.log$'
    foreach ($name in $Names) {
        if ($name -match $pattern) {
            if ([string]::CompareOrdinal($Matches[1], $oldest) -lt 0) { $name }
        }
    }
}

function ConvertFrom-RepairText {
    # repair-result.json can be written by a normal user, so nothing in it is trusted. Only a
    # known outcome word and a believable time are taken over.
    [CmdletBinding()]
    param($Text, [DateTimeOffset]$Now)
    $result = @{ outcome = ''; finishedAt = '' }
    $data = ConvertFrom-JsonText ([string]$Text)
    $outcome = Get-Field $data 'outcome' ''
    if ($outcome -isnot [string]) { return $result }
    if (@('running', 'not_needed', 'repaired', 'engine_failed', 'api_failed', 'error') -cnotcontains $outcome) { return $result }
    $result['outcome'] = $outcome
    $finished = ConvertTo-Time (Get-Field $data 'finishedAt')
    $age = Get-MinutesBetween $finished $Now
    if (($null -ne $age) -and ($age -ge -5) -and ($age -le 10080)) { $result['finishedAt'] = Format-Iso $finished }
    return $result
}

# ---------------------------------------------------------------- for docker-repair.ps1

function Test-DockerDead {
    # Docker is dead only when it did not answer twice and the port of ADD is closed as well.
    [CmdletBinding()]
    param([bool]$FirstAnswer, [bool]$SecondAnswer, [bool]$PortOpen)
    return ((-not $FirstAnswer) -and (-not $SecondAnswer) -and (-not $PortOpen))
}

function Select-DockerProcess {
    # Processes: hashtables with id, name and session. Only Docker's own programs in the given
    # Windows session; other users and other programs are never touched.
    [CmdletBinding()]
    param([object[]]$Processes, [int]$SessionId)
    foreach ($process in $Processes) {
        if ($process['session'] -ne $SessionId) { continue }
        if ($process['name'] -match '^(Docker Desktop|com\.docker\..+|docker)$') { $process }
    }
}

function Select-OtherLinux {
    # Text: the answer of "wsl --list --running --quiet". Gives the names of the running Linux
    # systems that are not Docker's own.
    [CmdletBinding()]
    param([string]$Text)
    # wsl.exe writes two bytes for each letter, so there is a zero after every one of them.
    foreach ($line in (($Text -replace '[^\x0A\x20-\x7E]', '') -split "`n")) {
        $name = $line.Trim()
        if ($name -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$') { continue }
        if ($name -match '^docker-desktop(-data)?$') { continue }
        $name
    }
}

function Get-StartWaitSeconds {
    # Docker Desktop that was started a moment ago gets time to finish its own start.
    [CmdletBinding()]
    param($StartedAt, [DateTimeOffset]$Now)
    $age = Get-MinutesBetween $StartedAt $Now
    if (($null -eq $age) -or ($age -ge 5)) { return 0 }
    return 300
}

# ==================================================================== Part 2: shared tools

function Read-TextFile {
    # status: ok, missing, too_big or error (locked or no access). Never throws.
    [CmdletBinding()]
    param([string]$Path, [int]$MaxBytes = 1048576)
    $result = @{ status = 'missing'; text = '' }
    for ($try = 1; $try -le 3; $try++) {
        $stream = $null
        try {
            if (-not [System.IO.File]::Exists($Path)) { $result['status'] = 'missing'; return $result }
            $share = [System.IO.FileShare]'ReadWrite, Delete'
            $stream = New-Object System.IO.FileStream($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, $share)
            if ($stream.Length -gt $MaxBytes) { $result['status'] = 'too_big'; return $result }
            $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8, $true)
            $result['text'] = $reader.ReadToEnd()
            $result['status'] = 'ok'
            return $result
        }
        catch { $result['status'] = 'error' }
        finally { if ($null -ne $stream) { $stream.Dispose() } }
        Start-Sleep -Milliseconds 200
    }
    return $result
}

function Save-TextFile {
    # Writes the file in one step: a reader sees the old or the new content, never half of it.
    [CmdletBinding()]
    param([string]$Path, [string]$Text)
    $temp = '{0}.{1}.tmp' -f $Path, [guid]::NewGuid().ToString('N')
    try {
        $bytes = (New-Object System.Text.UTF8Encoding($false)).GetBytes($Text)
        $stream = New-Object System.IO.FileStream($temp, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write)
        try {
            $stream.Write($bytes, 0, $bytes.Length)
            $stream.Flush($true)
        }
        finally { $stream.Dispose() }
        for ($try = 1; $try -le 5; $try++) {
            try {
                if ([System.IO.File]::Exists($Path)) { [System.IO.File]::Replace($temp, $Path, ($Path + '.bak')) }
                else { [System.IO.File]::Move($temp, $Path) }
                return
            }
            catch {
                if ($try -eq 5) { throw }
                Start-Sleep -Milliseconds 200
            }
        }
    }
    finally {
        if ([System.IO.File]::Exists($temp)) { [System.IO.File]::Delete($temp) }
    }
}

function Start-NativeCommand {
    # Starts a program without a window and reads both outputs in the background.
    [CmdletBinding()]
    param([string]$FilePath, [string]$Arguments = '')
    $job = @{ process = $null; output = $null; errors = $null; problem = ''; clock = [System.Diagnostics.Stopwatch]::StartNew() }
    try {
        $info = New-Object System.Diagnostics.ProcessStartInfo
        $info.FileName = $FilePath
        $info.Arguments = $Arguments
        $info.UseShellExecute = $false
        $info.CreateNoWindow = $true
        $info.RedirectStandardInput = $true
        $info.RedirectStandardOutput = $true
        $info.RedirectStandardError = $true
        $process = New-Object System.Diagnostics.Process
        $process.StartInfo = $info
        [void]$process.Start()
        $job['process'] = $process
        $job['output'] = $process.StandardOutput.ReadToEndAsync()
        $job['errors'] = $process.StandardError.ReadToEndAsync()
        $process.StandardInput.Close()
    }
    catch { $job['problem'] = $_.Exception.GetBaseException().Message }
    return $job
}

function Get-FinishedText {
    # Something the program started may keep its output open, so this never waits long.
    [CmdletBinding()]
    param($Reading)
    try { if (($null -ne $Reading) -and $Reading.Wait(2000)) { return [string]$Reading.Result } }
    catch { return '' }
    return ''
}

function Complete-NativeCommand {
    # Waits until LimitMs after the start, then ends the program. Never throws.
    [CmdletBinding()]
    param([hashtable]$Job, [int]$LimitMs)
    $result = @{ started = $false; timedOut = $false; exitCode = -1; output = ''; errors = ''; problem = $Job['problem'] }
    $process = $Job['process']
    if ($null -eq $process) { return $result }
    $result['started'] = $true
    try {
        $left = [math]::Max(0, $LimitMs - [int]$Job['clock'].ElapsedMilliseconds)
        if ($process.WaitForExit($left)) { $result['exitCode'] = $process.ExitCode }
        else {
            $result['timedOut'] = $true
            $process.Kill()
            [void]$process.WaitForExit(2000)
        }
    }
    catch { $result['problem'] = $_.Exception.GetBaseException().Message }
    $result['output'] = Get-FinishedText $Job['output']
    $result['errors'] = Get-FinishedText $Job['errors']
    try { $process.Dispose() } catch { $result['problem'] = $_.Exception.GetBaseException().Message }
    return $result
}

function Invoke-NativeCommand {
    [CmdletBinding()]
    param([string]$FilePath, [string]$Arguments, [int]$LimitMs)
    return (Complete-NativeCommand (Start-NativeCommand $FilePath $Arguments) $LimitMs)
}

function Start-HttpCheck {
    # Asks a web address in the background, without a proxy and without following redirects.
    [CmdletBinding()]
    param([string]$Url, [int]$LimitMs)
    $job = @{ client = $null; task = $null; problem = ''; clock = [System.Diagnostics.Stopwatch]::StartNew() }
    try {
        Add-Type -AssemblyName System.Net.Http
        $handler = New-Object System.Net.Http.HttpClientHandler
        $handler.UseProxy = $false
        $handler.AllowAutoRedirect = $false
        $client = New-Object System.Net.Http.HttpClient($handler)
        $job['client'] = $client
        $client.Timeout = [TimeSpan]::FromMilliseconds($LimitMs)
        $client.MaxResponseContentBufferSize = 4194304
        $job['task'] = $client.GetAsync($Url)
    }
    catch { $job['problem'] = $_.Exception.GetBaseException().Message }
    return $job
}

function Complete-HttpCheck {
    # status: the HTTP status, 0 for no answer, -1 when the question could not even be asked.
    [CmdletBinding()]
    param([hashtable]$Job, [int]$LimitMs)
    $result = @{ status = -1; problem = $Job['problem']; text = '' }
    if ($null -ne $Job['task']) {
        $result['status'] = 0
        try {
            $left = [math]::Max(0, $LimitMs - [int]$Job['clock'].ElapsedMilliseconds)
            if ($Job['task'].Wait($left)) {
                # The whole answer is here already, so reading its text does not wait.
                $result['text'] = [string]$Job['task'].Result.Content.ReadAsStringAsync().Result
                $result['status'] = [int]$Job['task'].Result.StatusCode
            }
            else { $result['problem'] = 'no answer in time' }
        }
        catch { $result['problem'] = $_.Exception.GetBaseException().Message }
    }
    try { if ($null -ne $Job['client']) { $Job['client'].Dispose() } }
    catch { $result['problem'] = $_.Exception.GetBaseException().Message }
    return $result
}

function Enter-NamedLock {
    # Gives the lock, or $null when another run holds it.
    [CmdletBinding()]
    param([string]$Name, [int]$WaitMs)
    $mutex = $null
    $owned = $false
    try {
        $mutex = New-Object System.Threading.Mutex($false, $Name)
        try { $owned = $mutex.WaitOne($WaitMs) }
        catch {
            # The last owner was ended in the middle of its work. The lock is ours now.
            if ($_.Exception.GetBaseException() -isnot [System.Threading.AbandonedMutexException]) { throw }
            $owned = $true
        }
    }
    catch { $owned = $false }
    if ($owned) { return $mutex }
    if ($null -ne $mutex) { $mutex.Dispose() }
    return $null
}

function Exit-NamedLock {
    [CmdletBinding()]
    param($Mutex)
    if ($null -eq $Mutex) { return }
    try { $Mutex.ReleaseMutex() } finally { $Mutex.Dispose() }
}
