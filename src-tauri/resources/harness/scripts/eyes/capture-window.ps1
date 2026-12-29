# Zahvat okna v PNG cherez PrintWindow (po HWND, bez polnogo ekrana i bez system-input).
# Ispolzovanie: capture-window.ps1 <processName> <outPng>
# Minimizovannoe okno daet pustyj кадр - snachala vosstanovi okno ili brat a11y/CDP.
$ErrorActionPreference = 'Stop'
$procName = if ($args[0]) { $args[0] } else { 'rui-desktop' }
$outPng = if ($args[1]) { $args[1] } else { "$env:TEMP\win-cap.png" }
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public class WinCap {
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint f);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
}
'@ -Language CSharp
$p = Get-Process $procName -ErrorAction Stop | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $p) { "NO WINDOW"; exit 1 }
$hwnd = $p.MainWindowHandle
$r = New-Object WinCap+RECT
[WinCap]::GetWindowRect($hwnd, [ref]$r) | Out-Null
$w = $r.Right - $r.Left; $h = $r.Bottom - $r.Top
if ($w -le 0 -or $h -le 0) { "BAD RECT"; exit 1 }
$bmp = New-Object System.Drawing.Bitmap($w, $h)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$hdc = $g.GetHdc()
$ok = [WinCap]::PrintWindow($hwnd, $hdc, 2)
$g.ReleaseHdc($hdc); $g.Dispose()
if (-not $ok) { "PRINTWINDOW FAILED"; exit 1 }
$bmp.Save($outPng, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
Write-Output ("SAVED " + $outPng + " " + $w + "x" + $h)
