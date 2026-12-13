# 常驻窗口助手：从 stdin 逐行读指令
# minimize / restore / dump / quit
# EnumWindows 直接枚举顶层窗口；同名窗口优先取「可见」的那个

$InputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$sig = @'
public delegate bool EnumProc(IntPtr h, IntPtr l);
[DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n);
[DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
[DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int n);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);

static System.Collections.Generic.List<string> acc;

static bool Cb(IntPtr h, IntPtr l) {
  var sb = new System.Text.StringBuilder(512);
  GetWindowText(h, sb, 512);
  var t = sb.ToString();
  if (t.Length == 0) return true;
  acc.Add(h.ToInt64().ToString() + "\t" + (IsWindowVisible(h) ? "1" : "0") + "\t" + t);
  return true;
}

public static string[] All() {
  acc = new System.Collections.Generic.List<string>();
  EnumWindows(Cb, IntPtr.Zero);
  return acc.ToArray();
}

public static long Find(string needle) {
  long any = 0;
  foreach (var s in All()) {
    var p = s.Split('\t');
    if (p.Length < 3 || !p[2].Contains(needle)) continue;
    if (p[1] == "1") return long.Parse(p[0]);
    if (any == 0) any = long.Parse(p[0]);
  }
  return any;
}
'@

$sw = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), (New-Object System.Text.UTF8Encoding($false)))
$sw.AutoFlush = $true

function Say($text) {
  $sw.WriteLine($text)
}

try {
  $null = Add-Type -MemberDefinition $sig -Name Win -Namespace SS -PassThru -ErrorAction Stop
} catch {
  Say ('addtype-failed: ' + $_.Exception.Message)
  exit 3
}

Say 'ready'

$needle = '录屏工坊 ·'

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $line = $line.Trim()
  if ($line -eq 'quit') { break }

  if ($line -eq 'dump') {
    $all = [SS.Win]::All()
    $titles = @()
    foreach ($w in $all) {
      $p = $w.Split("`t")
      if ($p.Length -ge 3 -and $p[1] -eq '1') { $titles += $p[2] }
      if ($titles.Count -ge 15) { break }
    }
    Say ('dump:' + $all.Count + '|' + ($titles -join ' ;; '))
    continue
  }

  if ($line -ne 'minimize' -and $line -ne 'restore') { Say ('bad:' + $line); continue }

  $hwnd = [SS.Win]::Find($needle)
  if ($hwnd -eq 0) {
    Say 'no-window'
    continue
  }

  $h = [IntPtr]$hwnd
  if ($line -eq 'restore') {
    $ok = [SS.Win]::ShowWindowAsync($h, 9)
    Start-Sleep -Milliseconds 120
    $fg = [SS.Win]::SetForegroundWindow($h)
    Say ('ok:1:restore:' + $ok + ':' + $fg)
  } else {
    $ok = [SS.Win]::ShowWindowAsync($h, 6)
    Say ('ok:1:minimize:' + $ok)
  }
}
