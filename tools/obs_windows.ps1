# Enumerate top-level windows of a process (read only). Output: JSON (hwnd, visible, minimized, title).
param([string]$Proc = "obs64")
$ErrorActionPreference = "Stop"
Add-Type -TypeDefinition @"
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class WinEnum {
  delegate bool P(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(P p, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  public static List<string> List(HashSet<uint> pids) {
    var r = new List<string>();
    EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); if (pids.Contains(p)) { var sb = new StringBuilder(512); GetWindowText(h, sb, 512); r.Add(h.ToInt64() + "\t" + (IsWindowVisible(h)?1:0) + "\t" + (IsIconic(h)?1:0) + "\t" + sb.ToString()); } return true; }, IntPtr.Zero);
    return r;
  }
}
"@
$pids = New-Object 'System.Collections.Generic.HashSet[uint32]'
Get-Process -Name $Proc -ErrorAction SilentlyContinue | ForEach-Object { [void]$pids.Add([uint32]$_.Id) }
$out = @()
foreach ($line in [WinEnum]::List($pids)) { $f = $line.Split("`t", 4); $out += [pscustomobject]@{ hwnd = $f[0]; visible = ($f[1] -eq "1"); minimized = ($f[2] -eq "1"); title = $f[3] } }
$json = ConvertTo-Json -InputObject @($out) -Compress
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Write-Output $json
