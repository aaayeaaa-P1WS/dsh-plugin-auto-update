// 重启桌面端 DSH。
//
// Host 是 Electron 主进程的子进程，拿不到 `app.relaunch()`；唯一可靠的办法是让一个
// **独立**的 powershell 等我们退出后把主进程杀掉再重新拉起 exe——它必须脱离我们的进程树，
// 否则 Stop-Process 会把这条命令自己也带走。
import { spawn } from 'node:child_process';

/** 当前进程是不是桌面端 Host：exe 名 + 父进程号都像桌面端才算。 */
export function desktopLaunchInfo() {
  const exe = typeof process.execPath === 'string' ? process.execPath : '';
  const base = exe.replace(/\\/g, '/').split('/').pop().toLowerCase();
  const isDesktop = base === 'deepseek harness.exe' || base === 'deepseek-harness.exe';
  const mainPid = Number(process.ppid) || 0;
  return { exe, isDesktop, mainPid };
}

/**
 * 排一次「退出 → 重启」。
 * @param {{ delayMs?: number }} [options] 先等多久再动手（给 HTTP 响应留时间）
 * @returns {{ ok: boolean, reason?: string, pid?: number, mainPid?: number, exe?: string }}
 */
export function scheduleDesktopRestart(options = {}) {
  const info = desktopLaunchInfo();
  if (!info.isDesktop) return { ok: false, reason: 'not-desktop', exe: info.exe };
  if (!Number.isInteger(info.mainPid) || info.mainPid <= 0) return { ok: false, reason: 'no-parent', exe: info.exe };
  const delayMs = Math.max(200, Math.min(20000, Number(options.delayMs) || 900));
  const exeQuoted = `'${info.exe.replace(/'/g, "''")}'`;
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `Start-Sleep -Milliseconds ${delayMs}`,
    `$target = ${info.mainPid}`,
    'try { Stop-Process -Id $target -Force -ErrorAction Stop } catch { }',
    'for ($i = 0; $i -lt 80; $i++) { if (-not (Get-Process -Id $target -ErrorAction SilentlyContinue)) { break }; Start-Sleep -Milliseconds 250 }',
    'Start-Sleep -Milliseconds 1200',
    `Start-Process -FilePath ${exeQuoted}`,
  ].join('; ');
  try {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    return { ok: true, pid: child.pid, mainPid: info.mainPid, exe: info.exe };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error), exe: info.exe };
  }
}
