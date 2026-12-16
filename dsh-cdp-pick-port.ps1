param([string]$Candidates = '7311,7312,5281,5290,5300,5400,6000,7000')
# Print the first candidate this machine can actually bind on 127.0.0.1.
# Windows reserved ranges (Hyper-V / WSL / Docker) make listen() throw for
# "normal" ports, and the ranges move between reboots, so binding is the test.
foreach ($c in ($Candidates -split ',')) {
  $port = 0
  if (-not [int]::TryParse($c.Trim(), [ref]$port)) { continue }
  try {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $port)
    $listener.Start()
    $listener.Stop()
    Write-Output $port
    exit 0
  } catch { }
}
exit 1