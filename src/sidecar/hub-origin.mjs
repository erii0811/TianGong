/**
 * Antigravity 2.40 的 Hub 可由本机语言服务以 HTTP 承载。
 * 必须先把页面来源与宿主关联，不能只凭窗口标题、路由或页面上的某个控件授权。
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

function localUrl(value, protocols) {
  try {
    const u = new URL(value);
    if (!protocols.includes(u.protocol) || !LOOPBACK.has(u.hostname) || u.username || u.password) return null;
    return u;
  } catch {
    return null;
  }
}

/** 列举窗口及确认主框架时使用相同的内置路由范围。 */
export function httpPageOrigin(url) {
  const page = localUrl(url, ['http:']);
  if (!page?.port) return '';
  if (!/^\/(?:index\.html|(?:c|forked|view|battle)\/[^/]+(?:\/.*)?|(?:feeds|settings|automations|customizations|plugins|tiangong)(?:\/.*)?)?$/.test(page.pathname)) return '';
  return page.origin;
}

export function httpHubOrigin(target, port) {
  if (target?.type !== 'page' || !Number.isInteger(port)) return '';
  const ws = localUrl(target.webSocketDebuggerUrl, ['ws:', 'wss:']);
  if (!ws || Number(ws.port) !== port || !ws.pathname.startsWith('/devtools/page/')) return '';
  return httpPageOrigin(target.url);
}

export function matchesLocalService(origin, address) {
  const raw = typeof address === 'string' ? address.trim() : '';
  if (!raw) return false;
  const page = localUrl(origin, ['http:']);
  const service = localUrl(/^https?:\/\//i.test(raw) ? raw : 'http://' + raw, ['http:']);
  // 宿主常用 localhost 声明 IPv4 服务。同端口的 IPv6 可能是另一进程。
  return Boolean(page?.port && service && page.port === service.port &&
    ((page.hostname === '[::1]') === (service.hostname === '[::1]')) &&
    service.pathname === '/' && !service.search && !service.hash);
}

// 部分 Windows 桌面启动方式没有传递语言服务地址。此时只接受同一安装下的宿主进程
// 及其直接启动的语言服务。脚本只回传布尔结果，不读取命令行、标题、会话或应用数据。
const OWNER_CHECK = `
$ErrorActionPreference = 'Stop'
$sockets = Get-NetTCPConnection -State Listen -LocalPort @([int]$env:TG_HUB_PORT, [int]$env:TG_DESKTOP_PORT)
function Get-TianGongListener([int]$number) {
  $owners = @($sockets | Where-Object { $_.LocalPort -eq $number -and $_.LocalAddress -in '127.0.0.1','::1' } |
    Select-Object -ExpandProperty OwningProcess -Unique)
  if ($owners.Count -ne 1) { throw 'unknown' }
  Get-CimInstance Win32_Process -Filter ('ProcessId=' + $owners[0])
}
$desktop = Get-TianGongListener $env:TG_DESKTOP_PORT
$hub = Get-TianGongListener $env:TG_HUB_PORT
if ($desktop.ExecutablePath -eq $env:TG_DESKTOP_EXE -and $hub.ExecutablePath -eq $env:TG_HUB_EXE -and
    $hub.ParentProcessId -eq $desktop.ProcessId) { Write-Output 'verified' }
`;

export function verifyDesktopListener(origin, port, env = process.env) {
  const page = localUrl(origin, ['http:']);
  if (process.platform !== 'win32' || !page?.port || !Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.resolve(false);
  }
  const desktop = basename(process.execPath).toLowerCase() === 'antigravity.exe'
    ? process.execPath : env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs', 'antigravity', 'Antigravity.exe');
  const system = process.env.SystemRoot;
  if (!system || !desktop || !existsSync(desktop)) return Promise.resolve(false);
  return new Promise(resolve => {
    execFile(join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', OWNER_CHECK], {
        windowsHide: true, timeout: 6000, maxBuffer: 16384,
        env: {
          SystemRoot: system, WINDIR: system, PATH: join(system, 'System32'),
          TG_HUB_PORT: page.port, TG_DESKTOP_PORT: String(port), TG_DESKTOP_EXE: desktop,
          TG_HUB_EXE: join(dirname(desktop), 'resources', 'bin', 'language_server.exe')
        }
      }, (error, stdout) => resolve(!error && stdout.trim() === 'verified'));
  });
}

/** 等待宿主导航实际出现。语言服务也可提供其他页面，不向这些页面或内嵌框架建立绑定。 */
export function httpHubProbe(origin) {
  return `(function(){
    try {
      if (globalThis.top !== globalThis || location.origin !== ${JSON.stringify(origin)}) return false;
      if (!globalThis.electronNative || !globalThis.agent || !globalThis.nativeStorage) return false;
      const nav = document.querySelector('[data-testid="sidebar-navigation-items"]');
      return !!(nav && (document.querySelector('[data-testid="plugins-button"]') ||
        document.querySelector('[data-testid="new-conversation-button"]')));
    } catch { return false; }
  })()`;
}
