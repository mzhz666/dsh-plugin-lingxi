# 灵犀凭据刷新工具
#
# 为什么需要：kso_sid 是 WPS 统一登录态的会话 Cookie（exp=259200s ≈ 3 天），
# 会过期。过期后代理会开始 401/InvalidArgument，需要重新从灵犀的
# Chromium Cookie 库解出来。
#
# 前置条件：
#   1. 灵犀必须**完全退出**（托盘也要退），否则 Cookie 库被独占、复制不出来
#   2. 用 `--remote-debugging-port` 重启过一次也行，但本脚本走的是离线解密
#
# 用法：
#   .\refresh-lingxi-cred.ps1

param(
  [string]$CredPath = (Join-Path $env:USERPROFILE '.dsh\lingxi-cred.json')
)

$ErrorActionPreference = 'Stop'

$Root = Join-Path $env:APPDATA 'WPS 灵犀'
if (-not (Test-Path $Root)) { throw "找不到灵犀配置目录: $Root" }

# 1. 进程必须已退出
$running = Get-Process -Name 'WPS 灵犀', 'lingxi' -ErrorAction SilentlyContinue
if ($running) {
  throw "灵犀仍在运行（pid: $($running.Id -join ', ')）。请完全退出（含托盘图标）后重试。"
}

$work = Join-Path $env:TEMP 'lingxi-cred-refresh'
New-Item -ItemType Directory -Force -Path $work | Out-Null

# 2. 复制 Cookie 库（business 分区里 kso_sid 最全）
$srcs = @(
  @{ name = 'business'; path = Join-Path $Root 'Partitions\lingxi-business-v2-88c1ebec20e668c19e01610b\Network\Cookies' },
  @{ name = 'passport'; path = Join-Path $Root 'Partitions\lingxi-passport-v2-bbfe556c31d0df910d8864a9\Network\Cookies' },
  @{ name = 'default';  path = Join-Path $Root 'Network\Cookies' }
)
foreach ($s in $srcs) {
  if (Test-Path $s.path) { Copy-Item $s.path (Join-Path $work "$($s.name).db") -Force }
}
Copy-Item (Join-Path $Root 'Local State') (Join-Path $work 'LocalState.json') -Force

# 3. 解 DPAPI → AES key
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class LingxiDpapi {
  [DllImport("crypt32.dll", SetLastError=true)]
  public static extern bool CryptUnprotectData(ref DATA_BLOB pDataIn, IntPtr ppszDataDescr, IntPtr pOptionalEntropy, IntPtr pvReserved, IntPtr pPromptStruct, int dwFlags, ref DATA_BLOB pDataOut);
  [StructLayout(LayoutKind.Sequential)] public struct DATA_BLOB { public int cbData; public IntPtr pbData; }
  public static byte[] Unprotect(byte[] data){
    DATA_BLOB inBlob = new DATA_BLOB(); DATA_BLOB outBlob = new DATA_BLOB();
    inBlob.cbData = data.Length; inBlob.pbData = Marshal.AllocHGlobal(data.Length);
    Marshal.Copy(data, 0, inBlob.pbData, data.Length);
    bool ok = CryptUnprotectData(ref inBlob, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, 0, ref outBlob);
    Marshal.FreeHGlobal(inBlob.pbData);
    if(!ok) throw new Exception("CryptUnprotectData failed: " + Marshal.GetLastWin32Error());
    byte[] result = new byte[outBlob.cbData];
    Marshal.Copy(outBlob.pbData, result, 0, outBlob.cbData);
    return result;
  }
}
'@

$ls = Get-Content (Join-Path $work 'LocalState.json') -Raw | ConvertFrom-Json
$blob = [Convert]::FromBase64String($ls.os_crypt.encrypted_key)
if ([Text.Encoding]::ASCII.GetString($blob[0..4]) -ne 'DPAPI') { throw "unexpected key prefix" }
$key = [LingxiDpapi]::Unprotect($blob[5..($blob.Length - 1)])
[System.IO.File]::WriteAllBytes((Join-Path $work 'aes.key'), $key)

# 4. AES-GCM 解 cookies（明文前 32 字节是 sha256(host_key)）
$py = Join-Path $Root 'python-env\python.exe'
if (-not (Test-Path $py)) { $py = (Get-Command python).Source }

$pyScript = @'
import sqlite3, os, json, sys
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

d = sys.argv[1]
key = open(os.path.join(d, "aes.key"), "rb").read()
aes = AESGCM(key)

def dec(ev):
    b = ev[3:]
    return aes.decrypt(b[:12], b[12:], None)[32:]

want = {"kso_sid", "wps_sid", "uid"}
out = {}
for fn in ("business.db", "passport.db", "default.db"):
    p = os.path.join(d, fn)
    if not os.path.exists(p):
        continue
    con = sqlite3.connect(p)
    for host, name, ev in con.execute("select host_key,name,encrypted_value from cookies"):
        if name not in want or name in out:
            continue
        try:
            out[name] = dec(ev).decode("utf-8")
        except Exception:
            pass
    con.close()

missing = want - out.keys()
if missing:
    print("MISSING:" + ",".join(sorted(missing)), file=sys.stderr)
    sys.exit(2)
print(json.dumps(out, ensure_ascii=False))
'@
$pyPath = Join-Path $work 'decrypt.py'
[System.IO.File]::WriteAllText($pyPath, $pyScript, (New-Object Text.UTF8Encoding($false)))

$json = & $py $pyPath $work
if ($LASTEXITCODE -ne 0) { throw "解密失败: $json" }
$c = $json | ConvertFrom-Json

# 5. 落盘（多账号 v2 格式）
#
# 4.0 起凭据文件是：
#   { version: 2, activeId, accounts: [{ id, uid, kso_sid, wps_sid, ... }] }
#
# 这个脚本原来会**整个覆盖**文件，导致已有的其它账号被冲掉。
# 现在改成：读出现有账号 → 按 uid 覆盖或追加 → 保留其它账号 → 写回。
#
# 老格式（顶层直接是 kso_sid）也能读，自动升成 v2。
$capturedAt = (Get-Date -Format 'yyyy-MM-ddTHH:mm:sszzz')
$newRecord = [ordered]@{
  id          = "$($c.uid)"
  uid         = "$($c.uid)"
  kso_sid     = $c.kso_sid
  wps_sid     = $c.wps_sid
  captured_at = $capturedAt
  source      = 'refresh-script'
  enabled     = $true
}

$accounts = @()
$activeId = "$($c.uid)"

if (Test-Path $CredPath) {
  try {
    $old = Get-Content -Path $CredPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($old.accounts) {
      # 已经是 v2：保留其它账号
      $accounts = @($old.accounts)
      if ($old.activeId) { $activeId = "$($old.activeId)" }
    } elseif ($old.kso_sid -and $old.uid) {
      # 老格式：先把它升成一条记录
      $accounts = @([ordered]@{
        id          = "$($old.uid)"
        uid         = "$($old.uid)"
        kso_sid     = $old.kso_sid
        wps_sid     = $old.wps_sid
        captured_at = $old.captured_at
        source      = if ($old.source) { $old.source } else { 'file' }
        enabled     = $true
      })
    }
  } catch {
    Write-Host "  读取现有凭据失败（将当作空文件处理）: $($_.Exception.Message)" -ForegroundColor Yellow
  }
}

# 按 uid 覆盖或追加
$found = $false
for ($i = 0; $i -lt $accounts.Count; $i++) {
  if ("$($accounts[$i].uid)" -eq "$($c.uid)") {
    # 保留用户手动设置的备注（note）
    $note = $accounts[$i].note
    $accounts[$i] = $newRecord
    if ($note) { $accounts[$i]['note'] = $note }
    $found = $true
    break
  }
}
if (-not $found) {
  $accounts += $newRecord
  # 原本没有 activeId（空文件）时，把新号设为当前
  if ($accounts.Count -eq 1) { $activeId = "$($c.uid)" }
}

$doc = [ordered]@{
  version  = 2
  activeId = $activeId
  accounts = $accounts
}
$doc | ConvertTo-Json -Depth 10 | Set-Content -Path $CredPath -Encoding UTF8

Write-Host "已写入 $CredPath（共 $($accounts.Count) 个账号）"
Write-Host "  uid     = $($c.uid)"
Write-Host "  kso_sid = $($c.kso_sid.Substring(0,24))…  (len $($c.kso_sid.Length))"
if ($accounts.Count -gt 1) {
  Write-Host "  现有账号：" -NoNewline
  Write-Host (($accounts | ForEach-Object { "$($_.uid)" }) -join ', ')
}
Write-Host ''
Write-Host "插件会自动检测到文件变化，无需重启 DSH。"
