# Installs (or reinstalls) the Kuro Code iPhone app from this PC.
# Plug the iPhone in with a USB cable, unlock it, then run:
#   powershell -ExecutionPolicy Bypass -File ios\install.ps1
# With a free Apple ID the app works for 7 days; run this again to renew it.
#
# One-time setup:
#   - WSL (Ubuntu) with xtool installed and signed in: https://github.com/xtool-org/xtool
#   - usbipd-win, and once, in PowerShell as administrator:  usbipd bind --hardware-id 05ac:12a8
param([string]$Distro = 'Ubuntu')
$env:WSL_UTF8 = 1
$usbipd = Join-Path $env:ProgramFiles 'usbipd-win\usbipd.exe'
$row = & $usbipd list | Where-Object { $_ -match '05ac:12a8' } | Select-Object -First 1
if (-not $row) {
  Write-Host 'No iPhone found. Plug it in with a USB cable, unlock it and tap Trust if it asks.'
  exit 1
}
if ($row -match 'Not shared') {
  Write-Host 'The iPhone is not shared with WSL yet. Run this once in PowerShell as administrator:'
  Write-Host '  usbipd bind --hardware-id 05ac:12a8'
  exit 1
}
$busid = ($row.Trim() -split '\s+')[0]
if ($row -notmatch 'Attached') {
  & $usbipd attach --wsl --busid $busid
  Start-Sleep -Seconds 3
}
# usbmuxd talks to the phone; it normally starts on its own when the phone is attached.
wsl -d $Distro -u root -- systemctl start usbmuxd
$sh = wsl -d $Distro -- wslpath -a ($PSScriptRoot.Replace('\', '/') + '/install.sh')
$src = wsl -d $Distro -- wslpath -a $PSScriptRoot.Replace('\', '/')
wsl -d $Distro -- bash $sh.Trim() $src.Trim()
if ($LASTEXITCODE -eq 0) {
  Write-Host 'Installed. If the iPhone says "Untrusted Developer": Settings > General > VPN & Device Management > your Apple ID > Trust.'
}
