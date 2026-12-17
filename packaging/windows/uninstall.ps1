# Removes the agentbase program, command, PATH entry and scheduled task for the current user. The data folder
# (%USERPROFILE%\.agentbase: the token, the database, saved logins) stays unless you pass -Purge.
[CmdletBinding()]
param(
  [string]$Prefix = (Join-Path $env:LOCALAPPDATA 'Programs\agentbase-server'),
  [switch]$Purge
)
$ErrorActionPreference = 'Stop'

$bin = Join-Path $Prefix 'bin'
$runtime = Join-Path $Prefix 'runtime\node.exe'
$taskName = 'agentbase'

Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
Get-Process -Name node -ErrorAction SilentlyContinue |
  Where-Object { $_.Path -eq $runtime } |
  Stop-Process -Force -ErrorAction SilentlyContinue

$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$parts = @($userPath -split ';' | Where-Object { $_ -and ($_ -ne $bin) })
[Environment]::SetEnvironmentVariable('Path', ($parts -join ';'), 'User')

# This script lives in the folder it removes, so the folder is deleted by a separate process after this one exits.
if (Test-Path $Prefix) {
  $cleanup = "Start-Sleep -Seconds 3; Remove-Item -LiteralPath '$Prefix' -Recurse -Force -ErrorAction SilentlyContinue"
  Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-WindowStyle', 'Hidden', '-Command', $cleanup) -WindowStyle Hidden
}
Write-Output 'agentbase program, command and server task removed'

if ($Purge) {
  $data = Join-Path $env:USERPROFILE '.agentbase'
  if (Test-Path $data) { Remove-Item -LiteralPath $data -Recurse -Force }
  Write-Output "data folder $data removed (token, sealing key, database, saved logins)"
} else {
  Write-Output "data folder kept: $(Join-Path $env:USERPROFILE '.agentbase') (run uninstall.cmd -Purge to delete it)"
}
