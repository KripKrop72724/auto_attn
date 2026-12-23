<#
.SYNOPSIS
Stores the login for the second copy of the ADD backup and switches that copy on.

.DESCRIPTION
Run it on the ADD server in an administrator Windows PowerShell window. Windows asks for the
user name and the password of the other server; type them yourself. The script tries them
first by writing, renaming, reading and deleting one small file in the shared folder. Only
when that works is the login stored in config\offsite.cred, with the password encrypted for
this computer. Only SYSTEM and administrators can open that file. The password is never shown
or logged.

The next nightly backup then also goes to the shared folder. Each copy needs about 6 GB
there, so 14 copies need about 90 GB.

.PARAMETER UseStoredLogin
Does not ask for a login: tries the one that is already stored and switches the second copy on.

.EXAMPLE
.\set-offsite-login.ps1 -OffsiteDir \\10.10.50.3\ADD-Backups

.EXAMPLE
.\set-offsite-login.ps1 -OffsiteDir \\10.10.50.3\ADD-Backups -UseStoredLogin
#>
[CmdletBinding()]
param(
    [string]$OffsiteDir = '',
    [switch]$UseStoredLogin,
    [string]$Root = 'C:\ProgramData\StateLife\ServerGuard'
)
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'backup-core.ps1')

$allowedSids = @('S-1-5-18', 'S-1-5-32-544')

# Does there exactly what the nightly backup needs, with a file of a few bytes.
function Test-OffsiteFolder([string]$Folder) {
    [void][IO.Directory]::CreateDirectory($Folder)
    $path = [IO.Path]::Combine($Folder, ('login-test-{0}.txt' -f [Guid]::NewGuid().ToString('N')))
    $renamed = $path + '.ok'
    $text = [Guid]::NewGuid().ToString('N')
    $back = ''
    try {
        [IO.File]::WriteAllText($path, $text)
        [IO.File]::Move($path, $renamed)
        $back = [IO.File]::ReadAllText($renamed)
    }
    finally {
        foreach ($file in @($path, $renamed)) { if ([IO.File]::Exists($file)) { [IO.File]::Delete($file) } }
    }
    if ($back -cne $text) { throw 'The test file came back different.' }
    if ([IO.File]::Exists($renamed)) { throw 'The test file could not be deleted.' }
}

# The rights are set while the file is still empty, so the login is never readable for others.
function Save-OffsiteLogin([string]$Path, [string]$Text) {
    $allow = [Security.AccessControl.AccessControlType]::Allow
    $full = [Security.AccessControl.FileSystemRights]::FullControl
    $rights = New-Object Security.AccessControl.FileSecurity
    $rights.SetAccessRuleProtection($true, $false)
    $rights.SetOwner((New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544')))
    foreach ($sid in $allowedSids) {
        $who = New-Object Security.Principal.SecurityIdentifier($sid)
        $rights.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($who, $full, $allow)))
    }
    $temporary = '{0}.{1}.tmp' -f $Path, [Guid]::NewGuid().ToString('N')
    try {
        [IO.File]::WriteAllText($temporary, '')
        [IO.File]::SetAccessControl($temporary, $rights)
        [IO.File]::WriteAllText($temporary, $Text, (New-Object Text.UTF8Encoding($false)))
        # File.Replace would keep the rights of the old file, so the old file goes first.
        if ([IO.File]::Exists($Path)) { [IO.File]::Delete($Path) }
        Move-BackupFile -From $temporary -To $Path
    }
    finally { if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) } }

    $rules = [IO.File]::GetAccessControl($Path).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
    $strangers = @($rules | Where-Object { $allowedSids -cnotcontains $_.IdentityReference.Value })
    if ($strangers.Count -gt 0) {
        [IO.File]::Delete($Path)
        throw 'The login file could not be protected, so it was deleted again.'
    }
}

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host 'Run this in an administrator PowerShell window.'
    exit 1
}

$configFile = Join-Path $Root 'config\guard.json'
$loginFile = Join-Path $Root 'config\offsite.cred'
try {
    # Everything that can go wrong without the password is checked before asking for it.
    $config = Read-BackupJsonFile $configFile
    if ($config.State -eq 'Broken') { throw 'guard.json cannot be read. Run install.ps1 again first.' }
    if ($OffsiteDir.Trim().Length -eq 0) { $OffsiteDir = Read-Host 'Shared folder on the other server, for example \\10.10.50.3\ADD-Backups' }
    $OffsiteDir = $OffsiteDir.Trim().TrimEnd('\')
    $shareRoot = Get-BackupShareRoot $OffsiteDir
    if ($null -eq $shareRoot) { throw 'The folder must look like \\10.10.50.3\ADD-Backups.' }
    $server = $shareRoot.TrimStart('\').Split('\')[0]

    if ($UseStoredLogin) {
        if (-not [IO.File]::Exists($loginFile)) { throw 'No login is stored yet. Run this again without -UseStoredLogin.' }
        $text = [IO.File]::ReadAllText($loginFile)
        try { $login = Unprotect-BackupLogin $text } catch { throw 'The stored login cannot be opened. Run this again without -UseStoredLogin.' }
    }
    else { $login = Get-Credential -Message ('Login for {0}. For a user of that server itself, type {1}\name.' -f $shareRoot, $server) }
    if ($null -eq $login -or $login.Password.Length -eq 0) { throw 'No user name and password were given.' }

    Write-Host ('Trying {0} ...' -f $OffsiteDir)
    $drive = Connect-BackupShare $shareRoot $login
    try { Test-OffsiteFolder $OffsiteDir } finally { Disconnect-BackupShare $drive $shareRoot }

    [void][IO.Directory]::CreateDirectory((Join-Path $Root 'config'))
    Save-OffsiteLogin $loginFile (Protect-BackupLogin $login)
    $updated = Set-BackupOffsiteInConfig $config.Data $OffsiteDir $loginFile
    Write-BackupTextFile -Path $configFile -Text (($updated | ConvertTo-Json -Depth 10) + "`r`n")
}
catch {
    Write-Host ('Not switched on: {0}' -f (Get-BackupErrorText $_))
    exit 1
}
Write-Host 'The login works and is stored. Only this computer can open it.'
Write-Host ('From the next nightly backup on, a second copy goes to {0}.' -f $OffsiteDir)
exit 0
