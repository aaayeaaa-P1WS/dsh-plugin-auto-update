// 读写当前 profile 的 pnpm-workspace.yaml，只管理顶层的 minimumReleaseAge。
// 冷静期是 pnpm 在执行安装时读取的，所以只存插件自己的 config 不会生效。
import { readdirSync, statSync } from 'node:fs';
import { readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const PROFILE_COOLDOWN_DEFAULT_MINUTES = 24 * 60;
export const PROFILE_COOLDOWN_MAX_MINUTES = 720 * 60;

export function profileCooldownPath(profileDir) {
  return join(profileDir, 'pnpm-workspace.yaml');
}

function trimStr(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function inspectWorkspaceFile(dir) {
  try {
    return { valid: statSync(profileCooldownPath(dir)).isFile(), error: null };
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      return { valid: false, error: null };
    }
    return { valid: false, error };
  }
}

function scanProfileWorkspaces(profilesRoot) {
  let entries;
  try {
    entries = readdirSync(profilesRoot, { withFileTypes: true });
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { found: [], error: null };
    }
    return {
      found: [],
      error: {
        target: profilesRoot,
        code: (error && error.code) || 'ERR',
        message: (error && error.message) || String(error),
      },
    };
  }
  const found = [];
  for (const entry of entries) {
    if (entry.isFile()) continue;
    const dir = join(profilesRoot, entry.name);
    const inspected = inspectWorkspaceFile(dir);
    if (inspected.error) {
      return {
        found,
        error: {
          target: dir,
          code: inspected.error.code || 'ERR',
          message: inspected.error.message || String(inspected.error),
        },
      };
    }
    if (inspected.valid) found.push({ name: entry.name, dir });
  }
  found.sort((a, b) => a.name.localeCompare(b.name));
  return { found, error: null };
}

/**
 * 解析当前 profile 目录与来源。优先级：
 *   1) 宿主 profileContext.dir（显式目标缺失时也不回退到别的目录）
 *   2) 环境变量 DSH_PROFILE_DIR
 *   3) 环境变量 DSH_PROFILE
 *   4) DSH_HOME/profiles 下唯一包含 pnpm-workspace.yaml 的目录
 *   5) 扫描遇到非 ENOENT 错误时返回 indeterminate（不推断写入目标）
 *   6) 多个有效工作区时返回 ambiguous（不猜测写入目标）
 *   7) 无有效工作区时兼容既有 default-desktop 路径（缺文件拒写）
 */
export function resolveProfile(env = process.env, dshHome = '', hostProfileDir = '') {
  const safeEnv = env && typeof env === 'object' ? env : {};
  const hostDir = trimStr(hostProfileDir);
  if (hostDir) {
    return { dir: hostDir, source: 'host', ambiguous: false, indeterminate: false, candidates: [] };
  }
  const direct = trimStr(safeEnv.DSH_PROFILE_DIR);
  if (direct) {
    return { dir: direct, source: 'env-dir', ambiguous: false, indeterminate: false, candidates: [] };
  }
  const root = trimStr(safeEnv.DSH_HOME) || trimStr(dshHome) || join(homedir(), '.dsh');
  const profilesRoot = join(root, 'profiles');
  const profile = trimStr(safeEnv.DSH_PROFILE);
  if (profile) {
    return { dir: join(profilesRoot, profile), source: 'env-profile', ambiguous: false, indeterminate: false, candidates: [] };
  }
  const scan = scanProfileWorkspaces(profilesRoot);
  if (scan.error) {
    return {
      dir: null,
      source: 'indeterminate',
      ambiguous: false,
      indeterminate: true,
      candidates: scan.found.map((item) => item.dir),
      warning: `扫描 profile 目录时遇到错误（${scan.error.code}：${scan.error.target}），无法确定当前 profile，暂不读写 pnpm-workspace.yaml`,
    };
  }
  if (scan.found.length === 1) {
    return { dir: scan.found[0].dir, source: 'single-workspace', ambiguous: false, indeterminate: false, candidates: [scan.found[0].dir] };
  }
  if (scan.found.length > 1) {
    return {
      dir: null,
      source: 'ambiguous',
      ambiguous: true,
      indeterminate: false,
      candidates: scan.found.map((item) => item.dir),
      warning: `检测到多个 profile 工作区（${scan.found.map((item) => item.name).join('、')}），未明确当前 profile，无法读写 pnpm-workspace.yaml`,
    };
  }
  return { dir: join(profilesRoot, 'desktop'), source: 'default-desktop', ambiguous: false, indeterminate: false, candidates: [] };
}

/** dshHome 是已经解析好的 DSH 数据目录（通常就是 ~/.dsh），不要在这里再拼一次 .dsh。 */
export function resolveProfileDir(env = process.env, dshHome = '', hostProfileDir = '') {
  return resolveProfile(env, dshHome, hostProfileDir).dir;
}

export function parseCooldownMinutes(text) {
  const source = String(text || '').replace(/^\uFEFF/, '');
  const lines = source.split(/\r?\n/);
  for (const line of lines) {
    const match = /^minimumReleaseAge\s*:\s*(.*)$/.exec(line);
    if (!match) continue;
    const value = match[1].replace(/\s+#.*$/, '').trim().replace(/^['"]|['"]$/g, '');
    if (!/^\d+(?:\.\d+)?$/.test(value)) return null;
    return Math.round(Number(value));
  }
  return null;
}

/** @returns {Promise<{path:string,exists:boolean,configured:boolean,minutes:number|null,effectiveMinutes:number,warning?:string}>} */
export async function readProfileCooldown(profileDir) {
  if (typeof profileDir !== 'string' || profileDir.trim() === '') {
    return {
      path: null,
      exists: false,
      configured: false,
      minutes: null,
      effectiveMinutes: null,
      warning: '无法确定当前 profile 目录（存在多个候选工作区或未指定目录）',
    };
  }
  const path = profileCooldownPath(profileDir);
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return {
        path,
        exists: false,
        configured: false,
        minutes: null,
        effectiveMinutes: PROFILE_COOLDOWN_DEFAULT_MINUTES,
      };
    }
    throw error;
  }
  const minutes = parseCooldownMinutes(text);
  if (minutes === null) {
    return {
      path,
      exists: true,
      configured: false,
      minutes: null,
      effectiveMinutes: PROFILE_COOLDOWN_DEFAULT_MINUTES,
      warning: 'pnpm-workspace.yaml 里没有有效的 minimumReleaseAge，暂按 pnpm 默认 24 小时',
    };
  }
  return { path, exists: true, configured: true, minutes, effectiveMinutes: minutes };
}

/**
 * 只改顶层 minimumReleaseAge，其他行和注释、换行符、BOM 原样保留。
 * 文件不存在时抛错，避免把别的 profile 配置误写坏。
 */
export async function writeProfileCooldown(profileDir, minutes) {
  const value = Math.round(Number(minutes));
  if (!Number.isFinite(value) || value < 0 || value > PROFILE_COOLDOWN_MAX_MINUTES) {
    throw new Error(`冷静期分钟数必须在 0–${PROFILE_COOLDOWN_MAX_MINUTES} 之间`);
  }
  if (typeof profileDir !== 'string' || profileDir.trim() === '') {
    throw new Error('无法确定当前 profile 目录（存在多个候选工作区或未指定目录），未改动任何设置');
  }
  const path = profileCooldownPath(profileDir);
  let original;
  try {
    original = await readFile(path, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw new Error(`找不到当前 profile 的 pnpm-workspace.yaml：${path}（未改动任何设置）`);
    }
    throw error;
  }
  const bom = original.startsWith('\uFEFF');
  const text = bom ? original.slice(1) : original;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  let found = false;
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^(minimumReleaseAge\s*:\s*)([^#\r\n]*?)(\s*(?:#.*)?)$/.exec(lines[index]);
    if (!match) continue;
    lines[index] = `${match[1]}${value}${match[3]}`;
    found = true;
    break;
  }
  let next;
  if (found) {
    next = lines.join(eol);
  } else {
    const base = text === '' ? '' : text.endsWith('\n') ? text : `${text}${eol}`;
    next = `${base}minimumReleaseAge: ${value}${eol}`;
  }
  const output = `${bom ? '\uFEFF' : ''}${next}`;
  const before = parseCooldownMinutes(text);
  if (output === original) return { path, changed: false, before, after: value };
  const tmp = `${path}.dsh-cooldown-${process.pid}-${Date.now()}.tmp`;
  await writeFile(tmp, output, 'utf8');
  try {
    await rename(tmp, path);
  } catch (error) {
    try {
      await unlink(tmp);
    } catch {
      /* 清理失败不覆盖原错误 */
    }
    throw error;
  }
  return { path, changed: true, before, after: value };
}
