param(
  [Parameter(Mandatory = $true)][int]$Port
)
# Reports whether the browser process that owns this CDP port was started with
# the flags that stop Chrome from clamping timers in hidden tabs.
#
# Prints exactly one token:
#   1  flags present (hidden-tab timers keep their real timing)
#   0  browser answers, but was started WITHOUT them (timers clamp to ~1s, later ~1/min)
#   2  cannot tell: no matching chrome.exe process, or WMI is unavailable
$procs = @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" -ErrorAction SilentlyContinue |
  Where-Object {
    $_.CommandLine -and
    $_.CommandLine -notmatch '--type=' -and
    $_.CommandLine -match ('--remote-debugging-port=' + $Port + '(?:\s|$)')
  })
if ($procs.Count -eq 0) { '2'; exit 0 }

$required = @(
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding'
)
$ok = $true
foreach ($p in $procs) {
  foreach ($flag in $required) {
    if ($p.CommandLine.IndexOf($flag, [StringComparison]::OrdinalIgnoreCase) -lt 0) { $ok = $false }
  }
}
if ($ok) { '1' } else { '0' }
