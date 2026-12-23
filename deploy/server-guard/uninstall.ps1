<#
.SYNOPSIS
Removes the server guard's scheduled tasks. Backups are never touched.

.DESCRIPTION
Run it in an administrator Windows PowerShell window. The scripts, settings and logs stay in
place unless -RemoveFiles is given.
#>
[CmdletBinding()]
param(
    [string]$Root = 'C:\ProgramData\StateLife\ServerGuard',
    [switch]$RemoveFiles
)
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run this in an administrator PowerShell window.'
}

$names = @('StateLife Server Guard', 'StateLife Docker Repair', 'StateLife ADD Nightly Backup')
foreach ($name in $names) {
    $task = Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue
    if ($task -and $name -ne $names[0] -and "$($task.State)" -eq 'Running') {
        throw "'$name' is running right now. Try again when it has finished."
    }
}
foreach ($name in $names) {
    if (Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue) {
        Unregister-ScheduledTask -TaskName $name -TaskPath '\' -Confirm:$false
        Write-Host "Removed the scheduled task '$name'."
    }
}

if ($RemoveFiles) {
    $Root = [IO.Path]::GetFullPath($Root).TrimEnd('\')
    # Only a folder that install.ps1 made has this file, so a wrong -Root deletes nothing.
    if (-not (Test-Path -LiteralPath (Join-Path $Root 'bin\guard-core.ps1') -PathType Leaf)) {
        throw "$Root is not a server guard folder. Nothing was deleted."
    }
    Remove-Item -LiteralPath $Root -Recurse -Force
    Write-Host "Deleted $Root."
}
else {
    Write-Host "The scripts, settings and logs are still in $Root."
}
Write-Host 'Backups were not touched. Nobody is watching this server now.'
Write-Host 'The Google script will soon report that the server is silent, and remind people again and again. To stop that, delete its two triggers in the Google project "ADD server alerts".'
