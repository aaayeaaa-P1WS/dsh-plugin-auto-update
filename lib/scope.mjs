// 更新范围纯判定函数：预览与实际更新共用，无任何 I/O 或宿主依赖。
const UPDATE_SCOPE_MODES = new Set(['all', 'enabled', 'allowlist', 'blocklist']);

/**
 * 根据更新范围配置，判定本地候选插件列表中每一项是否参与更新检查及原因。
 *
 * @param {Array<{ name: string, enabled?: boolean }>} bundles
 * @param {{ mode: string, includeEnabled?: boolean, excludeEnabled?: boolean, include?: string[], exclude?: string[] }} scope
 * @returns {Array<{ name: string, included: boolean, reason: string }>}
 */
export function evaluateScope(bundles, scope) {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) {
    throw new Error('更新范围（updateScope）配置无效：必须是对象');
  }
  const { mode } = scope;
  if (typeof mode !== 'string' || !UPDATE_SCOPE_MODES.has(mode)) {
    throw new Error(`更新范围（updateScope）配置无效：不支持的模式 "${String(mode)}"`);
  }

  const candidates = Array.isArray(bundles) ? bundles : [];
  const includeSet = new Set(Array.isArray(scope.include) ? scope.include : []);
  const excludeSet = new Set(Array.isArray(scope.exclude) ? scope.exclude : []);

  return candidates.map((bundle) => {
    const name = bundle.name;

    if (mode === 'all') {
      return { name, included: true, reason: 'all' };
    }

    if (mode === 'allowlist') {
      return includeSet.has(name)
        ? { name, included: true, reason: 'allowlist' }
        : { name, included: false, reason: 'not-allowlisted' };
    }

    if (mode === 'blocklist') {
      return excludeSet.has(name)
        ? { name, included: false, reason: 'blocklist' }
        : { name, included: true, reason: 'all' };
    }

    // enabled（跟随 DSH 启用状态）：严格按 Q27-B 优先级判定
    if (typeof bundle.enabled !== 'boolean') {
      return { name, included: false, reason: 'unknown-state' };
    }
    if (scope.excludeEnabled === true && excludeSet.has(name)) {
      return { name, included: false, reason: 'blocklist' };
    }
    if (scope.includeEnabled === true && includeSet.has(name)) {
      return { name, included: true, reason: 'allowlist' };
    }
    if (bundle.enabled === true) {
      return { name, included: true, reason: 'enabled' };
    }
    return { name, included: false, reason: 'disabled' };
  });
}
