# Installs agentbase for the current user. No administrator rights.
#   - the program goes to %LOCALAPPDATA%\Programs\agentbase-server, the command to its bin folder, which is added to the user PATH;
#   - a scheduled task starts the server at logon and restarts it if it fails;
#   - %USERPROFILE%\.agentbase (the token, the database, saved logins) is never touched.
# Run it again to upgrade. install.cmd runs this with the execution policy it needs.
[CmdletBinding()]
param(
  [string]$Prefix = (Join-Path $env:LOCALAPPDATA 'Programs\agentbase-server')
)
$ErrorActionPreference = 'Stop'

$src = $PSScriptRoot
$bin = Join-Path $Prefix 'bin'
$runtime = Join-Path $Prefix 'runtime\node.exe'
$taskName = 'agentbase'
$port = 3000

if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64') { throw "this package is for 64-bit Intel or AMD Windows, not $env:PROCESSOR_ARCHITECTURE" }

# Stop the running server first: its files are replaced below. Stopping the task ends the launcher; the server is a separate
# process, so it is stopped by its path.
function Stop-Server {
  Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  Get-Process -Name node -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -eq $runtime } |
    Stop-Process -Force -ErrorAction SilentlyContinue
}
Stop-Server

# Copy into a new folder and swap it in, so a failed copy never leaves a half-written program.
$staging = "$Prefix.new"
if (Test-Path $staging) { Remove-Item $staging -Recurse -Force }
New-Item -ItemType Directory -Path (Split-Path $Prefix -Parent) -Force | Out-Null
& robocopy.exe $src $staging /E /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "copying the package failed (robocopy exit $LASTEXITCODE)" }
if (Test-Path $Prefix) { Remove-Item $Prefix -Recurse -Force }
Move-Item $staging $Prefix

# The command folder goes on the user PATH once, at the end, so a second run does not add it again.
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$parts = @($userPath -split ';' | Where-Object { $_ -and ($_ -ne $bin) })
[Environment]::SetEnvironmentVariable('Path', (($parts + $bin) -join ';'), 'User')

# The task runs at this user's logon. Task Scheduler's defaults stop a task after 72 hours and never restart it, so both are set:
# no time limit, and a restart a minute after each failure (up to 999 times).
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$launcher = Join-Path $bin 'serve.vbs'
$task = @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Runs the agentbase server when you log on, and restarts it if it fails.</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>$user</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>$user</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>999</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>wscript.exe</Command>
      <Arguments>"$launcher"</Arguments>
    </Exec>
  </Actions>
</Task>
"@
Register-ScheduledTask -TaskName $taskName -Xml $task -Force | Out-Null
Start-ScheduledTask -TaskName $taskName

# Wait for the server to listen, so the install reports a working server rather than a registered task.
$up = $false
for ($i = 0; $i -lt 40 -and -not $up; $i++) {
  try {
    $client = New-Object System.Net.Sockets.TcpClient
    $client.Connect('127.0.0.1', $port)
    $client.Close()
    $up = $true
  } catch {
    Start-Sleep -Milliseconds 500
  }
}

$version = & (Join-Path $bin 'agentbase.cmd') --version
Write-Output "agentbase $version installed in $Prefix"
if ($up) {
  Write-Output "server: listening on 127.0.0.1:$port; it starts at each logon"
} else {
  Write-Output "server: not listening on 127.0.0.1:$port yet. Check it with: Get-ScheduledTask -TaskName $taskName"
}
Write-Output "command: $(Join-Path $bin 'agentbase.cmd') (a new terminal has it on PATH)"
