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
  /**
   * 新版本冷静期（小时）。null = 不覆盖 profile 里的 pnpm minimumReleaseAge；
   * 数字 = 保存设置时写入 profile，并在后续每轮检查前保持同步。
   */
  cooldownHours: null,
  /** 更新范围配置：默认全部候选插件 */
  updateScope: {
    mode: 'all',
    includeEnabled: false,
    excludeEnabled: false,
    include: [],
    exclude: [],
  },
};

const MODES = new Set(['startup', 'daily', 'interval']);
const UPDATE_SCOPE_MODES = new Set(['all', 'enabled', 'allowlist', 'blocklist']);
const PACKAGE_NAME_RE = /^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/;

function createScopeError(detail) {
  return new Error(`更新范围（updateScope）配置无效：${detail}`);
}

function normalizeScopeList(value, fallbackList, fieldName) {
  if (value === undefined) return [...fallbackList];
  if (!Array.isArray(value)) {
    throw createScopeError(`${fieldName} 必须是数组`);
  }
  const seen = new Set();
  const result = [];
  for (const item of value) {
    if (typeof item !== 'string' || !PACKAGE_NAME_RE.test(item)) {
      throw createScopeError(`${fieldName} 包含非法包名条目：${JSON.stringify(item)}`);
    }
    if (!seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return result;
}

function normalizeUpdateScope(raw, fallback, options = {}) {
  const { requireComplete = false } = options;
  const baseScope = fallback && typeof fallback === 'object' && !Array.isArray(fallback)
    ? fallback
    : CONFIG_DEFAULTS.updateScope;

  if (raw === undefined) {
    return {
      mode: baseScope.mode,
      includeEnabled: baseScope.includeEnabled,
      excludeEnabled: baseScope.excludeEnabled,
      include: [...baseScope.include],
      exclude: [...baseScope.exclude],
    };
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw createScopeError('必须是对象');
  }

  if (requireComplete && raw.mode === undefined) {
    throw createScopeError('缺少 mode 字段');
  }

  let mode = baseScope.mode;
  if (raw.mode !== undefined) {
    if (typeof raw.mode !== 'string' || !UPDATE_SCOPE_MODES.has(raw.mode)) {
      throw createScopeError(`不支持的模式 "${String(raw.mode)}"`);
    }
    mode = raw.mode;
  }

  let includeEnabled = baseScope.includeEnabled;
  if (raw.includeEnabled !== undefined) {
    if (typeof raw.includeEnabled !== 'boolean') {
      throw createScopeError('includeEnabled 必须是布尔值');
    }
    includeEnabled = raw.includeEnabled;
  }

  let excludeEnabled = baseScope.excludeEnabled;
  if (raw.excludeEnabled !== undefined) {
    if (typeof raw.excludeEnabled !== 'boolean') {
      throw createScopeError('excludeEnabled 必须是布尔值');
    }
    excludeEnabled = raw.excludeEnabled;
  }

  if (requireComplete) {
    if (mode === 'allowlist' && raw.include === undefined) {
      throw createScopeError('allowlist 模式缺少 include 名单');
    }
    if (mode === 'blocklist' && raw.exclude === undefined) {
      throw createScopeError('blocklist 模式缺少 exclude 名单');
    }
    if (mode === 'enabled' && includeEnabled === true && raw.include === undefined) {
      throw createScopeError('enabled 模式开启白名单时缺少 include 名单');
    }
    if (mode === 'enabled' && excludeEnabled === true && raw.exclude === undefined) {
      throw createScopeError('enabled 模式开启黑名单时缺少 exclude 名单');
    }
  }

  const include = normalizeScopeList(raw.include, baseScope.include, 'include');
  const exclude = normalizeScopeList(raw.exclude, baseScope.exclude, 'exclude');

  // 无论当前模式或开关状态如何，同一完整包名都不能同时出现在白名单与黑名单
  const excludeSet = new Set(exclude);
  for (const name of include) {
    if (excludeSet.has(name)) {
      throw createScopeError(`插件 "${name}" 不能同时存在于白名单和黑名单`);
    }
  }

  return { mode, includeEnabled, excludeEnabled, include, exclude };
}

function normalizeConfigInternal(input, base, options = {}) {
  const { requireCompleteScope = false } = options;
  const src = input && typeof input === 'object' ? input : {};
  const fallback = base && typeof base === 'object' ? base : CONFIG_DEFAULTS;
  const mode = MODES.has(src.mode) ? src.mode : fallback.mode;
  const dailyAtRaw = typeof src.dailyAt === 'string' ? src.dailyAt.trim() : fallback.dailyAt;
  const dailyAt = /^([01]\d|2[0-3]):([0-5]\d)$/.test(dailyAtRaw) ? dailyAtRaw : '09:30';
  const intervalHours = clamp(Number(src.intervalHours), fallback.intervalHours, 1, 48);
  const popupEnabled = typeof src.popupEnabled === 'boolean' ? src.popupEnabled : fallback.popupEnabled !== false;
  const enabled = typeof src.enabled === 'boolean' ? src.enabled : fallback.enabled !== false;
  const autoApply = typeof src.autoApply === 'boolean' ? src.autoApply : fallback.autoApply !== false;
  const cooldownHours = normalizeCooldown(src.cooldownHours, fallback.cooldownHours);
  const fallbackScope = fallback.updateScope === undefined
    ? normalizeUpdateScope(undefined, CONFIG_DEFAULTS.updateScope)
    : normalizeUpdateScope(fallback.updateScope, CONFIG_DEFAULTS.updateScope);
  const updateScope = normalizeUpdateScope(src.updateScope, fallbackScope, { requireComplete: requireCompleteScope });
  return { mode, dailyAt, intervalHours, popupEnabled, enabled, autoApply, cooldownHours, updateScope };
}

export function normalizeConfig(input, base) {
  return normalizeConfigInternal(input, base, { requireCompleteScope: false });
}

function normalizeCooldown(value, fallback) {
  if (value === null) return null;
  if (typeof value === 'boolean') value = undefined;
  if (value === undefined || value === '') {
    if (fallback === null || fallback === undefined) return null;
    value = fallback;
  }
  const n = Number(value);
  if (!Number.isFinite(n)) {
    if (fallback === null || fallback === undefined) return null;
    const fallbackNumber = Number(fallback);
    return Number.isFinite(fallbackNumber) ? Math.round(Math.max(0, Math.min(720, fallbackNumber)) * 100) / 100 : null;
  }
  return Math.round(Math.max(0, Math.min(720, n)) * 100) / 100;
}

function clamp(value, fallback, min, max) {
  const n = Number.isFinite(value) ? value : Number(fallback);
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

export async function readConfigFile(path) {
  let parsed;
  try {
    const text = await readFile(path, 'utf8');
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return normalizeConfigInternal(parsed, CONFIG_DEFAULTS, { requireCompleteScope: true });
}

export async function writeConfigFile(path, value) {
  const next = normalizeConfigInternal(value, CONFIG_DEFAULTS, { requireCompleteScope: true });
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
