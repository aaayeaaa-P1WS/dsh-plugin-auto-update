// 用户的更新设置（GUI 里改的那份），存在 ~/.dsh/auto-update/config.json。
// 与 cordis.patch.yml 里的 config 合并：patch 优先做默认，GUI 写下的值覆盖它。
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { dirname } from 'node:path';

export const CONFIG_DEFAULTS = {
  /** startup = 每次打开 DSH 查；daily = 每天固定时间查；interval = 每隔 N 小时查 */
  mode: 'startup',
  /** mode=daily 时的时刻，本地时间 HH:MM */
  dailyAt: '09:30',
  /** mode=interval 时间隔小时数 */
  intervalHours: 6,
  /** 每天第一次打开时弹一次更新结果 */
  popupEnabled: true,
  /** 总开关 */
  enabled: true,
  /** 是否直接安装（关掉就只检查） */
  autoApply: true,
};

const MODES = new Set(['startup', 'daily', 'interval']);

export function normalizeConfig(input, base) {
  const src = input && typeof input === 'object' ? input : {};
  const fallback = base && typeof base === 'object' ? base : CONFIG_DEFAULTS;
  const mode = MODES.has(src.mode) ? src.mode : fallback.mode;
  const dailyAtRaw = typeof src.dailyAt === 'string' ? src.dailyAt.trim() : fallback.dailyAt;
  const dailyAt = /^([01]\d|2[0-3]):([0-5]\d)$/.test(dailyAtRaw) ? dailyAtRaw : '09:30';
  const intervalHours = clamp(Number(src.intervalHours), fallback.intervalHours, 1, 48);
  const popupEnabled = typeof src.popupEnabled === 'boolean' ? src.popupEnabled : fallback.popupEnabled !== false;
  const enabled = typeof src.enabled === 'boolean' ? src.enabled : fallback.enabled !== false;
  const autoApply = typeof src.autoApply === 'boolean' ? src.autoApply : fallback.autoApply !== false;
  return { mode, dailyAt, intervalHours, popupEnabled, enabled, autoApply };
}

function clamp(value, fallback, min, max) {
  const n = Number.isFinite(value) ? value : Number(fallback);
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

export async function readConfigFile(path) {
  try {
    const text = await readFile(path, 'utf8');
    const parsed = JSON.parse(text);
    return normalizeConfig(parsed, CONFIG_DEFAULTS);
  } catch {
    return null;
  }
}

export async function writeConfigFile(path, value) {
  const next = normalizeConfig(value, CONFIG_DEFAULTS);
  try {
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.tmp`;
    await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    await rename(tmp, path);
    return next;
  } catch {
    return null;
  }
}

/** 本地日期的 HH:MM 分钟数。 */
export function minutesOfDay(date = new Date()) {
  return (date.getHours() || 0) * 60 + (date.getMinutes() || 0);
}

/** 'HH:MM' → 分钟数 */
export function parseDailyAt(text) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(text || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : 9 * 60 + 30;
}

/**
 * tick 这一轮该不该动手（boot 那一轮另有逻辑）。
 * @returns {{ due: boolean, why: string }}
 */
export function tickDue(config, state, now = new Date()) {
  if (config.mode === 'daily') {
    const today = localDay(now);
    if (state.lastDay === today) return { due: false, why: `今天（${today}）已经检查过` };
    const target = parseDailyAt(config.dailyAt);
    if (minutesOfDay(now) < target) return { due: false, why: `今天 ${config.dailyAt} 之后才检查` };
    return { due: true, why: `每天 ${config.dailyAt} 的定时检查` };
  }
  if (config.mode === 'interval') {
    const last = Date.parse(state.lastCheckAt || '');
    if (!Number.isFinite(last)) return { due: true, why: '还没检查过' };
    const gapMs = config.intervalHours * 3600 * 1000;
    if (now.getTime() - last < gapMs) {
      const at = new Date(last + gapMs);
      return { due: false, why: `每 ${config.intervalHours} 小时一次，下次 ${localTime(at)}` };
    }
    return { due: true, why: `每 ${config.intervalHours} 小时的定时检查` };
  }
  return { due: false, why: '启动时检查模式（tick 只补欠账）' };
}

export function localDay(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function localTime(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return typeof value === 'string' ? value : '?';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
