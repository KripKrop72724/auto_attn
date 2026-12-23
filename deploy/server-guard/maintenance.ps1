<#
.SYNOPSIS
Tells the server guard to stay quiet during planned work.

.DESCRIPTION
While it is on, the guard sends no alerts and repairs nothing. It switches itself off when the
time is over, so nobody has to remember it. The longest time is 12 hours.

.EXAMPLE
.\maintenance.ps1 -Minutes 60 -Reason 'Windows updates'

.EXAMPLE
.\maintenance.ps1 -Off
#>
[CmdletBinding()]
param(
    [ValidateRange(0, 720)][int]$Minutes = 0,
    [string]$Reason = '',
    [switch]$Off,
    [string]$Root = 'C:\ProgramData\StateLife\ServerGuard'
)
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'

$path = Join-Path $Root 'flags\maintenance.json'
if ($Off) {
    if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force }
    Write-Host 'The guard is watching again.'
    return
}
if ($Minutes -gt 0) {
    if (-not $Reason) { throw 'Say why with -Reason, for example -Reason ''Windows updates''.' }
    $until = [DateTimeOffset]::Now.AddMinutes($Minutes)
    $flag = [pscustomobject]@{
        until  = $until.ToString('yyyy-MM-ddTHH:mm:sszzz', [Globalization.CultureInfo]::InvariantCulture)
        reason = $Reason
    }
    $temporary = '{0}.{1}.tmp' -f $path, [Guid]::NewGuid().ToString('N')
    [IO.File]::WriteAllText($temporary, ($flag | ConvertTo-Json), (New-Object Text.UTF8Encoding($false)))
    if (Test-Path -LiteralPath $path) { [IO.File]::Replace($temporary, $path, [NullString]::Value) }
    else { [IO.File]::Move($temporary, $path) }
    Write-Host ('The guard stays quiet until {0:dd MMM HH:mm}.' -f $until.LocalDateTime)
    return
}
if (Test-Path -LiteralPath $path) { Get-Content -LiteralPath $path -Raw }
else { Write-Host 'The guard is watching. Use -Minutes and -Reason to keep it quiet during planned work.' }
