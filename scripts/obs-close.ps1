# Close one OBS process gracefully: OBS ignores WM_CLOSE while hidden in the tray,
# so show its main window minimized without activating it, then post WM_CLOSE.
param([Parameter(Mandatory=$true)][int]$ProcessId)
Add-Type @"
using System; using System.Text; using System.Runtime.InteropServices;
public class ObsCloser { public delegate bool P(IntPtr h, IntPtr l);
[DllImport("user32.dll")] static extern bool EnumWindows(P p, IntPtr l);
[DllImport("user32.dll")] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
[DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
[DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int c);
public static IntPtr FindObs(uint target){ IntPtr found=IntPtr.Zero; EnumWindows((h,l)=>{ uint p; GetWindowThreadProcessId(h,out p); if(p==target){ var sb=new StringBuilder(256); GetWindowText(h,sb,256); if(sb.ToString().StartsWith("OBS ")) { found=h; return false; } } return true; }, IntPtr.Zero); return found; } }
"@
$h = [ObsCloser]::FindObs([uint32]$ProcessId)
if ($h -eq [IntPtr]::Zero) { Write-Output "no-main-window"; exit 3 }
[ObsCloser]::ShowWindowAsync($h, 7) | Out-Null
Start-Sleep -Milliseconds 1500
[ObsCloser]::PostMessage($h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
Write-Output "posted"
