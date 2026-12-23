<#
Runs the commands of the guide ("Restoring a backup", steps 3 to 6) exactly as they stand there, on a
small database that has the same names as on the server: makes a backup like the nightly one, destroys
data, follows the guide, and checks that everything is back.
It creates containers with the names of ADD, so it only runs on a throwaway GitHub runner.
#>
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
if (-not $env:GITHUB_ACTIONS) { throw 'This test is only for a throwaway GitHub runner.' }
# Exit codes are checked by hand below, so a newer PowerShell must not turn them into errors itself.
$PSNativeCommandUseErrorActionPreference = $false

$folder = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
. (Join-Path $folder 'backup-core.ps1')
$image = 'postgres:16-alpine'
$project = 'attendance-device-dashboard'
$postgres = "$project-postgres-1"
$network = 'restore-guide'
$backup = Join-Path $env:RUNNER_TEMP 'add-nightly.dump'
$script:notes = @()
$script:passed = 0

function Assert-Equal($Expected, $Actual, [string]$What) {
    if ([string]$Expected -cne [string]$Actual) { throw "FAILED: $What. Expected '$Expected' but got '$Actual'." }
    $script:passed++
    Write-Host "ok  $What"
}
function Invoke-Docker([string[]]$Arguments) {
    $answer = & docker $Arguments
    if ($LASTEXITCODE -ne 0) { throw "docker $($Arguments[0]) $($Arguments[1]) ended with exit code $LASTEXITCODE" }
    return $answer
}
function Get-Answer([string]$Database, [string]$Sql) {
    return [string](Invoke-Docker @('exec', $postgres, 'psql', '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-U', 'add_service', '-d', $Database, '-c', $Sql))
}
function Wait-Answer([string]$Expected, [string]$Database, [string]$Sql, [string]$What) {
    $answer = ''
    for ($try = 0; $try -lt 30 -and $answer -cne $Expected; $try++) {
        if ($try -gt 0) { Start-Sleep -Seconds 1 }
        $answer = Get-Answer $Database $Sql
    }
    Assert-Equal $Expected $answer $What
}
# Stands in for maintenance.ps1, which needs Windows, and takes the same parameters.
function Set-GuardNote {
    param([int]$Minutes = 0, [string]$Reason = '', [switch]$Off)
    $script:notes += $(if ($Off) { 'off' } else { "$Minutes minutes" })
}

# A small ADD: the database, and three parts that keep a connection to it open all the time.
$secret = [Guid]::NewGuid().ToString('N')
[void](Invoke-Docker @('network', 'create', $network))
[void](Invoke-Docker @('run', '-d', '--name', $postgres, '--network', $network, '-e', 'POSTGRES_USER=add_service', '-e', 'POSTGRES_DB=attendance_devices', '-e', "POSTGRES_PASSWORD=$secret", $image))
for ($try = 0; $try -lt 60; $try++) {
    [void](& docker exec $postgres pg_isready -h 127.0.0.1 -U add_service -d attendance_devices)
    if ($LASTEXITCODE -eq 0) { break }
    Start-Sleep -Seconds 1
}
[void](Get-Answer 'attendance_devices' @'
CREATE TABLE people (id serial PRIMARY KEY, name text NOT NULL);
CREATE TABLE punches (id bigserial PRIMARY KEY, person_id int NOT NULL REFERENCES people (id), at timestamptz NOT NULL);
CREATE INDEX punches_person_at ON punches (person_id, at);
CREATE EXTENSION pg_stat_statements;
INSERT INTO people (name) SELECT 'Person ' || n FROM generate_series(1, 200) n;
INSERT INTO punches (person_id, at) SELECT 1 + n % 200, timestamptz '2026-01-01 00:00+00' + n * interval '7 minutes' FROM generate_series(1, 20000) n;
'@)
foreach ($part in @('add-api', 'add-provisioner', 'add-watchdog')) {
    [void](Invoke-Docker @('run', '-d', '--name', "$project-$part-1", '--network', $network, '--stop-timeout', '1', '-e', "PGPASSWORD=$secret", $image,
            'sh', '-c', "sleep 100000 | psql -X -h $postgres -U add_service -d attendance_devices"))
}
$connected = "SELECT count(*) FROM pg_stat_activity WHERE datname = 'attendance_devices' AND client_addr IS NOT NULL"
Wait-Answer '3' 'attendance_devices' $connected 'three parts of ADD use the database'

$content = "SELECT count(*) || ' ' || md5(string_agg(p.id || ' ' || n.name || ' ' || p.at, ',' ORDER BY p.id)) FROM punches p JOIN people n ON n.id = p.person_id"
$before = Get-Answer 'attendance_devices' $content
[void](Invoke-Docker @('exec', $postgres, 'sh', '-c', (Get-BackupDumpCommand '/tmp/add-nightly.dump' 600)))
[void](Invoke-Docker @('cp', "${postgres}:/tmp/add-nightly.dump", $backup))
[void](Get-Answer 'attendance_devices' 'DROP TABLE punches; DELETE FROM people WHERE id > 10;')

# The guide, line by line.
$commands = @()
$inPart = $false
$inCode = $false
foreach ($line in [IO.File]::ReadAllLines((Join-Path $folder 'README.md'))) {
    if ($line -like '## *') { $inPart = ($line -ceq '## Restoring a backup'); continue }
    if (-not $inPart) { continue }
    if ($line -match '^\s*```') { $inCode = -not $inCode; continue }
    if ($inCode -and $line.Trim()) { $commands += $line.Trim() }
}
Assert-Equal 4 @($commands | Where-Object { $_ -match 'pg_restore|RENAME TO|docker stop' }).Count 'the guide still has its main commands'
foreach ($command in $commands) {
    Write-Host "> $command"
    $command = $command.Replace('C:\ProgramData\StateLife\ServerGuard\bin\maintenance.ps1', 'Set-GuardNote').Replace('<backup file>', "'$backup'")
    $global:LASTEXITCODE = 0
    . ([scriptblock]::Create($command))
    if ($LASTEXITCODE -ne 0) { throw "This command of the guide failed: $command" }
}

Assert-Equal $before (Get-Answer 'attendance_devices' $content) 'every record is back'
Assert-Equal '20001' (Get-Answer 'attendance_devices' 'INSERT INTO punches (person_id, at) VALUES (1, now()) RETURNING id') 'new records continue with the next number'
Assert-Equal 't' (Get-Answer 'attendance_devices' "SELECT count(*) = 3 FROM pg_stats WHERE schemaname = 'public' AND tablename = 'punches'") 'the database knows its own data, so it is fast at once'
Assert-Equal '10' (Get-Answer 'attendance_devices_old' 'SELECT count(*) FROM people') 'the old database is still there'
Wait-Answer '3' 'attendance_devices' $connected 'all parts of ADD are back and use the restored database'
Assert-Equal '360 minutes, off' ($script:notes -join ', ') 'the guard was told before and after'
Assert-Equal '' ([string](Invoke-Docker @('exec', $postgres, 'sh', '-c', 'ls /tmp/restore.dump 2>/dev/null || true'))) 'no copy of the backup stays behind'
Write-Host "$script:passed restore guide checks passed"
