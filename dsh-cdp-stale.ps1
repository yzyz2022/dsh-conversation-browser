param(
  [Parameter(Mandatory = $true)][string]$Profile,
  [switch]$Kill
)
# Prints how many chrome.exe processes still own this user-data-dir.
# With -Kill it terminates them (only the debug browser, never the user's own).
$procs = @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($Profile, [StringComparison]::OrdinalIgnoreCase) -ge 0 })
if ($Kill) {
  foreach ($p in $procs) { try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop } catch { } }
}
$procs.Count