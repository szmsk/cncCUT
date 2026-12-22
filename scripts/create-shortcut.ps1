# Creates a Windows Desktop shortcut for cncCUT Pro
$ErrorActionPreference = 'Stop'

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$TargetExe = Join-Path $ProjectRoot 'dist\win-unpacked\cncCUT Pro.exe'
$IconPath = Join-Path $ProjectRoot 'assets\icon.ico'
$DesktopDir = [Environment]::GetFolderPath('Desktop')
$ShortcutPath = Join-Path $DesktopDir 'cncCUT Pro.lnk'

if (-not (Test-Path $IconPath)) {
    throw "Icon file not found: $IconPath. Run 'node scripts/generate-icon.mjs' first."
}

$WshShell = New-Object -ComObject WScript.Shell
$Shortcut = $WshShell.CreateShortcut($ShortcutPath)
$Shortcut.TargetPath = $TargetExe
$Shortcut.WorkingDirectory = Split-Path -Parent $TargetExe
$Shortcut.IconLocation = "$IconPath,0"
$Shortcut.Description = 'cncCUT Pro — CAD/CAM dla wypalarki plazmowej Eckert DIN'
$Shortcut.Save()

Write-Output "Created shortcut: $ShortcutPath -> $TargetExe (icon: $IconPath)"
