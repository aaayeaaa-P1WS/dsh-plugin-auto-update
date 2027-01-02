import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { apply } from '../index.js';
import { CONFIG_DEFAULTS, normalizeConfig, readConfigFile, writeConfigFile } from '../lib/store.mjs';

const defaultScope = {
  mode: 'all',
  includeEnabled: false,
  excludeEnabled: false,
  include: [],
  exclude: [],
};
const bundles = ['a', 'b', 'c', 'd', 'e', 'f'].map((shortName, index) => ({
  name: `@example/${shortName}`,
  enabled: index < 3,
}));
const lists = { include: ['@example/c', '@example/e'], exclude: ['@example/b', '@example/f'] };

function assertScope(evaluateScope, candidates, scope, decisions) {
  const expected = candidates.map(({ name }, index) => {
    const [included, reason] = decisions[index];
    return { name, included, reason };
  });
  const byName = (left, right) => left.name.localeCompare(right.name);
  assert.deepEqual([...evaluateScope(candidates, scope)].sort(byName), expected.sort(byName));
}

async function configFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-auto-update-scope-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'config.json');
}

const all = [true, 'all'];
const enabled = [true, 'enabled'];
const disabled = [false, 'disabled'];
const allowlisted = [true, 'allowlist'];
const notAllowlisted = [false, 'not-allowlisted'];
const blocklisted = [false, 'blocklist'];
const unknown = [false, 'unknown-state'];

for (const [mode, includeEnabled, excludeEnabled, decisions] of [
  ['all', true, true, [all, all, all, all, all, all]],
  ['enabled', false, false, [enabled, enabled, enabled, disabled, disabled, disabled]],
  ['enabled', true, false, [enabled, enabled, allowlisted, disabled, allowlisted, disabled]],
  ['enabled', false, true, [enabled, blocklisted, enabled, disabled, disabled, blocklisted]],
  ['enabled', true, true, [enabled, blocklisted, allowlisted, disabled, allowlisted, blocklisted]],
  ['allowlist', false, true, [notAllowlisted, notAllowlisted, allowlisted, notAllowlisted, allowlisted, notAllowlisted]],
  ['blocklist', true, false, [all, blocklisted, all, all, all, blocklisted]],
]) {
  test(`T01 ${mode}, include=${includeEnabled}, exclude=${excludeEnabled}`, async () => {
    const { evaluateScope } = await import('../lib/scope.mjs');
    assertScope(evaluateScope, bundles, { ...lists, mode, includeEnabled, excludeEnabled }, decisions);
  });
}

for (const [mode, decisions] of [
  ['all', [all, all]],
  ['enabled', [enabled, disabled]],
  ['allowlist', [notAllowlisted, notAllowlisted]],
  ['blocklist', [all, all]],
]) {
  test(`T02 ${mode} with empty lists and newly installed unlisted plugins`, async () => {
    const { evaluateScope } = await import('../lib/scope.mjs');
    const scope = { ...defaultScope, mode, includeEnabled: true, excludeEnabled: true };
    assertScope(evaluateScope, [bundles[0], bundles[3]], scope, decisions);
    const newlyInstalled = [
      { name: '@example/new-enabled', enabled: true },
      { name: '@example/new-disabled', enabled: false },
    ];
    assertScope(evaluateScope, newlyInstalled, { ...scope, ...lists }, decisions);
  });
}

test('T02 new config defaults to all with empty lists', () => {
  assert.deepEqual(normalizeConfig({}, CONFIG_DEFAULTS).updateScope, defaultScope);
});

const following = { ...lists, mode: 'enabled', includeEnabled: true, excludeEnabled: true };
const unknownAllowed = { name: '@example/e' };
const unknownBlocked = { name: '@example/b' };

for (const [label, candidates, decisions] of [
  ['unknown despite an active allowlist match', [unknownAllowed], [unknown]],
  ['mixed known and unknown states',
    [bundles[0], unknownAllowed, unknownBlocked, { name: '@example/unlisted' }, bundles[2], bundles[5]],
    [enabled, unknown, unknown, unknown, allowlisted, blocklisted]],
]) {
  test(`T03 ${label}`, async () => {
    const { evaluateScope } = await import('../lib/scope.mjs');
    assertScope(evaluateScope, candidates, following, decisions);
  });
}

test('T04 legacy config defaults to all with empty lists', async (t) => {
  const path = await configFixture(t);
  await writeFile(path, JSON.stringify({ mode: 'daily', dailyAt: '08:00' }), 'utf8');
  assert.deepEqual((await readConfigFile(path))?.updateScope, defaultScope);
});

for (const [mode, includeEnabled, excludeEnabled] of [
  ['all', true, false],
  ['allowlist', false, true],
  ['blocklist', true, true],
]) {
  test(`T04 switching through ${mode} preserves following preferences and lists`, () => {
    const updateScope = { ...following, includeEnabled, excludeEnabled };
    const base = { ...CONFIG_DEFAULTS, updateScope };
    const switched = normalizeConfig({ updateScope: { mode } }, base);
    const restored = normalizeConfig({ updateScope: { mode: 'enabled' } }, switched);
    assert.deepEqual(
      [switched.updateScope, restored.updateScope],
      [{ ...updateScope, mode }, updateScope],
    );
  });
}

test('T04 both lists and preferences survive a config file round trip', async (t) => {
  const path = await configFixture(t);
  await writeConfigFile(path, { ...CONFIG_DEFAULTS, updateScope: following });
  assert.deepEqual((await readConfigFile(path))?.updateScope, following);
});

for (const [label, updateScope] of [
  ['null scope', null],
  ['unknown mode', { ...defaultScope, mode: 'invalid' }],
  ['invalid list', { ...following, include: '@example/c' }],
]) {
  test(`T04 normalization rejects ${label}`, () => {
    assert.throws(() => normalizeConfig({ updateScope }, CONFIG_DEFAULTS), Error);
  });
}

test('T04 reading an existing malformed scope rejects the file', async (t) => {
  const path = await configFixture(t);
  await writeFile(path, JSON.stringify({ updateScope: { ...defaultScope, mode: 'invalid' } }), 'utf8');
  await assert.rejects(() => readConfigFile(path), error => (
    error instanceof Error && !('syscall' in error) && /updateScope|更新范围/.test(error.message)
  ));
});

const isScopeValidationError = (error) => (
  error instanceof Error && !('syscall' in error) && /updateScope|更新范围/.test(error.message)
);

for (const [label, updateScope] of [
  ['empty object', {}],
  ['lists without mode', { include: ['@example/a'] }],
  ['allowlist without include', { mode: 'allowlist' }],
  ['blocklist without exclude', { mode: 'blocklist' }],
  ['enabled with active includeEnabled but missing include', { mode: 'enabled', includeEnabled: true }],
  ['enabled with active excludeEnabled but missing exclude', { mode: 'enabled', excludeEnabled: true }],
]) {
  test(`T04 reading incomplete persisted scope rejects: ${label}`, async (t) => {
    const path = await configFixture(t);
    await writeFile(path, JSON.stringify({ updateScope }), 'utf8');
    await assert.rejects(() => readConfigFile(path), isScopeValidationError);
  });
}

test('T04 writing incomplete scope rejects without overwriting valid config', async (t) => {
  const path = await configFixture(t);
  const valid = { ...CONFIG_DEFAULTS, updateScope: following };
  await writeConfigFile(path, valid);
  await assert.rejects(
    () => writeConfigFile(path, { updateScope: { include: ['@example/a'] } }),
    isScopeValidationError,
  );
  assert.deepEqual((await readConfigFile(path))?.updateScope, following);
});

for (const [label, updateScope, expected] of [
  ['explicit empty blocklist', { mode: 'blocklist', exclude: [] }, { ...defaultScope, mode: 'blocklist' }],
  ['explicit empty allowlist', { mode: 'allowlist', include: [] }, { ...defaultScope, mode: 'allowlist' }],
  ['enabled with explicit empty active allowlist', { mode: 'enabled', includeEnabled: true, include: [] },
    { ...defaultScope, mode: 'enabled', includeEnabled: true }],
  ['enabled with explicit empty active blocklist', { mode: 'enabled', excludeEnabled: true, exclude: [] },
    { ...defaultScope, mode: 'enabled', excludeEnabled: true }],
  ['all mode omitting optional lists', { mode: 'all' }, defaultScope],
]) {
  test(`T04 reading complete persisted scope with empty or optional lists: ${label}`, async (t) => {
    const path = await configFixture(t);
    await writeFile(path, JSON.stringify({ updateScope }), 'utf8');
    assert.deepEqual((await readConfigFile(path))?.updateScope, expected);
  });
}

test('T04 partial update with valid base keeps existing scope fields', () => {
  const base = { ...CONFIG_DEFAULTS, updateScope: following };
  const updated = normalizeConfig({ updateScope: { includeEnabled: false } }, base);
  assert.deepEqual(updated.updateScope, { ...following, includeEnabled: false });
});

for (const [includeEnabled, excludeEnabled] of [[true, true], [true, false], [false, false]]) {
  test(`T05 conflicting lists are rejected with include=${includeEnabled}, exclude=${excludeEnabled}`, () => {
    const bothLists = ['@example/shared'];
    const updateScope = { ...following, includeEnabled, excludeEnabled, include: bothLists, exclude: bothLists };
    assert.throws(() => normalizeConfig({ updateScope }, CONFIG_DEFAULTS), Error);
  });
}

const reinstalledScope = { ...following, include: ['@example/e'], exclude: ['@example/b'] };

test('T05 both uninstalled names survive saving and reading config', async (t) => {
  const path = await configFixture(t);
  await writeConfigFile(path, { ...CONFIG_DEFAULTS, updateScope: reinstalledScope });
  const saved = await readConfigFile(path);
  await writeConfigFile(path, saved);
  assert.deepEqual((await readConfigFile(path))?.updateScope, reinstalledScope);
});

test('T05 reinstalling the same full names restores both list decisions', async () => {
  const { evaluateScope } = await import('../lib/scope.mjs');
  assertScope(evaluateScope, [bundles[0]], reinstalledScope, [enabled]);
  assertScope(evaluateScope, [bundles[0], bundles[4], bundles[1]], reinstalledScope,
    [enabled, allowlisted, blocklisted]);
});

const sameShortName = { ...following, include: ['@one/shared'], exclude: ['@two/shared'] };

test('T05 different scopes with the same short name can occupy opposite lists', () => {
  assert.deepEqual(normalizeConfig({ updateScope: sameShortName }, CONFIG_DEFAULTS).updateScope, sameShortName);
});

test('T05 list matching uses the full package name', async () => {
  const { evaluateScope } = await import('../lib/scope.mjs');
  const candidates = [
    { name: '@one/shared', enabled: false },
    { name: '@two/shared', enabled: true },
    { name: '@three/shared', enabled: true },
  ];
  assertScope(evaluateScope, candidates, sameShortName, [allowlisted, blocklisted, enabled]);
});

test('T05 valid package names are accepted in both lists', () => {
  const validNames = [
    'plugin-example',
    'plugin.example',
    'plugin_example',
    '@author/plugin-example',
    '@aaayeaaa-p1ws/dsh-plugin-auto-update',
    '@deepseek-ai/dsh-market',
  ];
  const withInclude = normalizeConfig({ updateScope: { ...defaultScope, include: validNames } }, CONFIG_DEFAULTS);
  const withExclude = normalizeConfig({ updateScope: { ...defaultScope, exclude: validNames } }, CONFIG_DEFAULTS);
  assert.deepEqual(withInclude.updateScope.include, validNames);
  assert.deepEqual(withExclude.updateScope.exclude, validNames);
});

test('T05 invalid package name entries are rejected in both lists', () => {
  const invalidNames = [
    '',
    '   ',
    'plugin example',
    'plugin-example@1.0.0',
    '@author/plugin-example@1.0.0',
    '@author/',
    '@author',
    'a/b/c',
    'https://example.com/plugin',
    'file:../plugin',
    '../plugin',
    123,
  ];
  for (const field of ['include', 'exclude']) {
    for (const invalid of invalidNames) {
      assert.throws(
        () => normalizeConfig({ updateScope: { ...defaultScope, [field]: [invalid] } }, CONFIG_DEFAULTS),
        isScopeValidationError,
        `expected ${field} to reject ${JSON.stringify(invalid)}`,
      );
    }
  }
});

test('T05 reading persisted blocklist with versioned package spec rejects the file', async (t) => {
  const path = await configFixture(t);
  await writeFile(path, JSON.stringify({
    updateScope: { mode: 'blocklist', exclude: ['@example/b@1.0.0'] },
  }), 'utf8');
  await assert.rejects(() => readConfigFile(path), isScopeValidationError);
});

async function integrationFiles(t, config, previous) {
  const configPath = await configFixture(t);
  const home = dirname(configPath);
  const stateDir = join(home, 'auto-update');
  const profileDir = join(home, 'profile');
  await mkdir(stateDir);
  await mkdir(profileDir);
  const settings = join(stateDir, 'config.json');
  const profile = join(profileDir, 'pnpm-workspace.yaml');
  await writeFile(settings, JSON.stringify({ ...CONFIG_DEFAULTS, ...config }));
  if (previous) await writeFile(join(stateDir, 'state.json'), JSON.stringify({ lastResult: previous }));
  return { settings, profile, env: { DSH_HOME: home, DSH_PROFILE_DIR: profileDir } };
}

function mountHost(pm, delaySeconds) {
  const disposers = [];
  let handler;
  apply({
    inject: (_names, callback) => { if (pm) callback({ pluginManager: pm }); },
    effect: (callback) => disposers.push(callback()),
    webServer: {
      getOrigin: () => 'http://market.invalid',
      register: (route) => { handler = route.handler; },
    },
    tools: { register() {} },
  }, { delaySeconds });
  assert.equal(typeof handler, 'function');
  return {
    dispose: () => disposers.forEach(dispose => dispose?.()),
    async requestRaw(method, path, raw) {
      const stream = raw instanceof Readable
        ? raw
        : Readable.from(raw === undefined || raw === null ? [] : [Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw))]);
      const req = Object.assign(stream, {
        method, url: `/dsh-auto-update/${path}`,
      });
      let status;
      let body;
      await handler(req, {
        writeHead: (code) => { status = code; },
        end: (text) => { body = JSON.parse(text); },
      }, { principal: { kind: 'owner' } });
      return { status, body };
    },
    async request(method, path, payload) {
      const req = Object.assign(Readable.from(payload ? [Buffer.from(JSON.stringify(payload))] : []), {
        method, url: `/dsh-auto-update/${path}`,
      });
      let status;
      let body;
      await handler(req, {
        writeHead: (code) => { status = code; },
        end: (text) => { body = JSON.parse(text); },
      }, { principal: { kind: 'owner' } });
      return { status, body };
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function startHost(t, config, { pm, boot = false, previous, fetch, expectInvalid = false, setupFiles } = {}) {
  let host;
  const unexpectedFetch = [];
  t.after(() => {
    host?.dispose();
    assert.deepEqual(unexpectedFetch, []);
  });
  const files = await integrationFiles(t, config, previous);
  if (setupFiles) await setupFiles(files);
  const originalEnv = Object.fromEntries(Object.keys(files.env).map(key => [key, process.env[key]]));
  t.mock.method(globalThis, 'fetch', fetch ?? (async (url) => {
    unexpectedFetch.push(url);
    throw new Error(`unexpected HTTP request: ${url}`);
  }));
  try {
    Object.assign(process.env, files.env);
    host = mountHost(pm, boot ? 0 : 600);
  } finally {
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  const targetEvent = expectInvalid ? 'config-invalid' : 'armed';
  await waitFor(`apply to emit ${targetEvent}`, async () => {
    const { body } = await host.request('GET', 'log');
    return body.entries.some(entry => entry.event === targetEvent);
  });
  return { ...host, ...files };
}

async function waitFor(label, read) {
  const deadline = Date.now() + 7000;
  do {
    const value = await read();
    if (value) return value;
    await delay(15);
  } while (Date.now() < deadline);
  assert.fail(`timed out waiting for ${label}`);
}

function nativeHost(entries) {
  const queried = [];
  const installed = [];
  const pm = {
    async listBundles() {
      return entries.map(({ name, enabled }) => ({
        name, enabled, update: 'registry', version: '1.0.0', installed: true,
      }));
    },
    async listVersions(name) {
      queried.push(name);
      return { status: 'listed', installed: '1.0.0', versions: [{ version: '2.0.0', bundle: true }] };
    },
    async updateBundle(name, version) {
      installed.push(name);
      return { result: { application: 'applied', version } };
    },
  };
  return { pm, queried, installed };
}

const [eligible, excluded, market, self] = [
  '@example/eligible', '@example/excluded', '@deepseek-ai/dsh-market', '@aaayeaaa-p1ws/dsh-plugin-auto-update',
];
const restricted = { ...defaultScope, mode: 'allowlist', include: [eligible] };
const scopeDiagnostic = /updateScope|更新范围|范围配置/i;
const latestDiagnostic = /已是最新|已是最新版|up.to.date/i;

for (const [label, boot, autoApply] of [
  ['automatic boot', true, true],
  ['manual run', false, true],
  ['check only', false, false],
]) {
  test(`T06 ${label} queries and installs only the selected bundle`, async (t) => {
    const { pm, queried, installed } = nativeHost(
      [eligible, excluded, market, self].map(name => ({ name, enabled: true })),
    );
    const { request } = await startHost(t, { updateScope: restricted, autoApply }, { pm, boot });
    const result = boot
      ? await waitFor('boot check', async () => {
        const { body } = await request('GET', 'status');
        return !body.running && body.last?.reason === 'boot' && body.last;
      })
      : (await request('POST', 'run')).body.result;
    assert.deepEqual({
      queried, installed, checked: result?.checked, updatable: result?.updatable,
      applied: result?.applied.map(item => item.name), failed: result?.failed,
    }, {
      queried: [eligible], installed: autoApply ? [eligible] : [], checked: 1, updatable: 1,
      applied: autoApply ? [eligible] : [], failed: [],
    });
  });
}

for (const updateScope of [
  defaultScope, { ...defaultScope, mode: 'enabled' }, restricted,
  { ...defaultScope, mode: 'blocklist', exclude: [excluded] },
]) {
  test(`T07 legacy HTTP with ${updateScope.mode} scope`, async (t) => {
    const calls = [];
    const capabilities = 'GET /dsh-market/api/v1/capabilities';
    const summary = 'GET /dsh-market/api/v1/updates/summary';
    const { request } = await startHost(t, { updateScope }, {
      async fetch(url, init) {
        const call = `${init.method} ${new URL(url).pathname}`;
        calls.push(call);
        if (call === capabilities) return Response.json({ schema: 'dsh-market/update-api/v1' });
        if (call === summary) return Response.json({ checked: 4, packages: [] });
        throw new Error(`unexpected market request: ${call}`);
      },
    });
    const { status, body } = await request('POST', 'run');
    if (updateScope.mode === 'all') {
      assert.deepEqual([status, body.ok, calls, body.result?.checked], [200, true, [capabilities, summary], 4]);
    } else {
      const messages = [body.error, body.skipped, body.result?.note].filter(Boolean).join(' ');
      const explainsPause = /pluginManager|宿主|筛选|全量|host|filter/i.test(messages)
        && /暂停|中止|跳过|不支持|无法|不能|不足|缺少|unsupported|cannot|unavailable/i.test(messages);
      assert.deepEqual({
        updateRequests: calls.filter(call => call !== capabilities),
        notice: explainsPause && !latestDiagnostic.test(messages) ? 'paused with explanation' : messages,
      }, { updateRequests: [], notice: 'paused with explanation' });
    }
  });
}

const [busy, other, inactive, cannotDisable, alsoBusy] = [
  '@example/busy', '@example/other', '@example/inactive', '@example/cannot-disable', '@example/also-busy',
];

for (const [label, autoApply, exceptional] of [
  ['reruns the pre-disable scope', true, false],
  ['checks without installing', false, false],
  ['recovers after a check exception and continues after a restore exception', true, true],
]) {
  test(`T08 fix ${label}`, async (t) => {
    assert.match(process.execPath, /(?:^|[/\\])node(?:\.exe)?$/i, 'repair requires ordinary Node');
    const original = [busy, other, inactive, excluded, ...(exceptional ? [cannotDisable, alsoBusy] : [])];
    const entries = original.map(name => ({ name, enabled: name !== inactive }));
    const { pm, queried, installed } = nativeHost(entries);
    const blockers = [busy, excluded, inactive, ...(exceptional ? [cannotDisable, alsoBusy] : [])];
    const toggled = [];
    let versionFailure = false;
    let restoreFailure;
    pm.setBundleEnabled = async (name, enabled) => {
      toggled.push([name, enabled]);
      if (!enabled && name === cannotDisable) throw new Error('fixture disable failed');
      const entry = entries.find(item => item.name === name);
      if (exceptional && enabled && !entry.enabled && [busy, alsoBusy].includes(name) && !restoreFailure) {
        restoreFailure = name;
        throw new Error('fixture restore failed');
      }
      entry.enabled = enabled;
      return { application: 'applied' };
    };
    const { listVersions } = pm;
    const busyStatesAtQuery = [];
    pm.listVersions = async (name) => {
      const answer = await listVersions(name);
      if (name === busy) busyStatesAtQuery.push(entries.find(item => item.name === busy).enabled);
      if (exceptional && name === other) {
        versionFailure = true;
        throw new Error('fixture version query failed');
      }
      return answer;
    };
    const { request } = await startHost(t, {
      autoApply, updateScope: { ...defaultScope, mode: 'enabled', excludeEnabled: true, exclude: [excluded] },
    }, { pm, previous: { failed: blockers.map(name => ({ name, inUse: true })) } });
    const start = await request('POST', 'fix');
    assert.deepEqual([start.status, start.body.started], [200, true]);
    const status = await waitFor('fix completion', async () => {
      const { body } = await request('GET', 'status');
      return body.fix?.startedAt && !body.fix.running && body;
    });
    const disabled = toggled.filter(([, enabled]) => !enabled).map(([name]) => name).sort();
    const restored = toggled.filter(([, enabled]) => enabled).map(([name]) => name);
    const states = Object.fromEntries(entries.map(({ name, enabled }) => [name, enabled]));
    if (exceptional) {
      const logs = (await request('GET', 'log')).body.entries;
      const diagnostics = JSON.stringify({ fix: status.fix, result: status.last, logs });
      const outsideScope = name => name === excluded || name === inactive;
      assert.deepEqual({
        versionFailure,
        checkErrorVisible: diagnostics.includes('fixture version query failed'),
        outOfScopeQueries: queried.filter(outsideScope),
        outOfScopeInstalls: installed.filter(outsideScope),
        disabled,
        restored: [...restored].sort(),
        continuedAfterRestoreFailure: Boolean(restoreFailure) && restored
          .slice(restored.indexOf(restoreFailure) + 1)
          .some(name => [busy, alsoBusy].includes(name) && states[name]),
        restoreErrorVisible: diagnostics.includes('fixture restore failed'),
        states,
      }, {
        versionFailure: true,
        checkErrorVisible: true,
        outOfScopeQueries: [],
        outOfScopeInstalls: [],
        disabled: [busy, cannotDisable, alsoBusy].sort(),
        restored: [busy, alsoBusy].sort(),
        continuedAfterRestoreFailure: true,
        restoreErrorVisible: true,
        states: Object.fromEntries(original.map(name => [name, name !== inactive && name !== restoreFailure])),
      });
      return;
    }
    const eligibleNames = [busy, other].sort();
    assert.deepEqual({
      queried: queried.sort(),
      installed: installed.sort(),
      disabled: autoApply ? disabled : disabled.filter(name => name !== busy),
      restored: autoApply ? restored : restored.filter(name => name !== busy),
      busyStatesAtQuery: autoApply ? busyStatesAtQuery : [],
      states,
    }, {
      queried: eligibleNames,
      installed: autoApply ? eligibleNames : [],
      disabled: autoApply ? [busy] : [],
      restored: autoApply ? [busy] : [],
      busyStatesAtQuery: autoApply ? [false] : [],
      states: Object.fromEntries(original.map(name => [name, name !== inactive])),
    });
  });
}

for (const cooldownHours of [null, 6]) {
  test(`T09 saving only lists preserves cooldown ${cooldownHours} and other settings`, async (t) => {
    const config = {
      ...CONFIG_DEFAULTS, mode: 'daily', dailyAt: '08:15', intervalHours: 12,
      enabled: false, autoApply: false, popupEnabled: false, cooldownHours, updateScope: following,
    };
    const { request, settings, profile } = await startHost(t, config);
    const yaml = `packages:\n  - plugins/*\nminimumReleaseAge: ${cooldownHours === null ? 75 : 360}\n`;
    await writeFile(profile, yaml);
    const updateScope = { ...following, include: [eligible], exclude: [excluded] };
    const { status, body } = await request('POST', 'config', { updateScope });
    const expected = { ...config, updateScope };
    assert.deepEqual([status, body.config, await readConfigFile(settings), await readFile(profile, 'utf8')],
      [200, expected, expected, yaml]);
  });
}

async function invalidStartup(settings, restricted) {
  const rejected = [];
  const recordRejection = (error) => rejected.push(String(error));
  process.on('unhandledRejection', recordRejection);
  const http = [];
  globalThis.fetch = async (url) => {
    http.push(url);
    throw new Error(`unexpected HTTP request: ${url}`);
  };
  const [allowed] = restricted.include;
  const { pm, queried, installed } = nativeHost([
    { name: allowed, enabled: true }, { name: '@example/outside', enabled: true },
  ]);
  const { request, dispose } = mountHost(pm, 0);
  try {
    // Give the real boot timer its turn; a forced probe also handles implementations that pause during apply.
    await delay(1100);
    const invalid = await waitFor('invalid configuration check', async () => {
      const reply = await request('POST', 'run');
      return reply.body.skipped !== '上一轮还没跑完' && reply.body;
    });
    const { body: log } = await request('GET', 'log');
    const badCalls = { http: [...http], queried: [...queried], installed: [...installed] };
    await writeFile(settings, JSON.stringify({ updateScope: restricted }));
    const { body: repaired } = await request('POST', 'run');
    const { body: status } = await request('GET', 'status');
    return {
      rejected, badCalls, invalid,
      messages: log.entries.filter(entry => ['warn', 'error'].includes(entry.level)).map(entry => entry.message),
      repaired, scope: status.config?.updateScope, http, queried, installed,
    };
  } finally {
    dispose();
    process.off('unhandledRejection', recordRejection);
  }
}

test('G1-03 apply pauses on an invalid persisted scope and rereads it after repair', async (t) => {
  assert.match(process.execPath, /(?:^|[/\\])node(?:\.exe)?$/i);
  const { settings, env } = await integrationFiles(t, { updateScope: { mode: 'invalid' } });
  const script = `
    import assert from 'node:assert/strict';
    import { writeFile } from 'node:fs/promises';
    import { Readable } from 'node:stream';
    import { setTimeout as delay } from 'node:timers/promises';
    import { apply } from ${JSON.stringify(new URL('../index.js', import.meta.url).href)};
    ${mountHost}
    ${nativeHost}
    ${waitFor}
    console.log(JSON.stringify(await (${invalidStartup})(${JSON.stringify(settings)}, ${JSON.stringify(restricted)})));
  `;
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath, ['--unhandled-rejections=throw', '--input-type=module', '-e', script],
    { env: { ...process.env, ...env }, timeout: 12000, windowsHide: true },
  );
  assert.equal(stderr, '');
  const { rejected, badCalls, invalid, messages, repaired, scope, http, queried, installed } = JSON.parse(stdout);
  const diagnostic = [invalid.error, invalid.skipped, invalid.result?.note, ...messages].filter(Boolean).join(' ');
  assert.deepEqual({
    rejected, badCalls, diagnostic: scopeDiagnostic.test(diagnostic) ? 'invalid update scope reported' : diagnostic,
    scope, http, queried, installed, repaired: repaired.result?.applied.map(item => item.name) ?? repaired.error,
  }, {
    rejected: [], badCalls: { http: [], queried: [], installed: [] }, diagnostic: 'invalid update scope reported',
    scope: restricted, http: [], queried: [eligible], installed: [eligible], repaired: [eligible],
  });
});

// ------------------------------------------------------------ Green 2 返工回归测试（G2-R01 ~ G2-R06）

test('G2-R01 recovering invalid persisted scope preserves all other settings and rolls back on failure', async (t) => {
  const { pm, queried, installed } = nativeHost([{ name: eligible, enabled: true }]);
  const brokenConfig = {
    mode: 'daily',
    dailyAt: '08:15',
    intervalHours: 12,
    popupEnabled: false,
    enabled: false,
    autoApply: false,
    cooldownHours: 6,
    updateScope: { mode: 'invalid' },
  };
  const { request, settings, profile } = await startHost(t, brokenConfig, { pm, expectInvalid: true });
  const originalRaw = await readFile(settings, 'utf8');

  // 非法或不完整的修复请求必须拒绝，且不能覆盖原配置或恢复检查。
  for (const [label, patch] of [
    ['allowlist missing include', { updateScope: { mode: 'allowlist' } }],
    ['missing mode', { updateScope: { include: [eligible] } }],
    ['versioned blocklist entry', { updateScope: { mode: 'blocklist', exclude: ['@example/b@1.0.0'] } }],
    ['patch without updateScope', { enabled: true }],
  ]) {
    const reply = await request('POST', 'config', patch);
    assert.equal(reply.status, 400, label);
    assert.match(reply.body.error || '', scopeDiagnostic, label);
    assert.equal(await readFile(settings, 'utf8'), originalRaw, label);
  }
  const paused = await request('POST', 'run');
  assert.equal(paused.body.ok, false);
  assert.deepEqual([queried, installed], [[], []]);

  // profile 写入失败时，必须回滚原配置文件且不更新内存缓存。
  const failSave = await request('POST', 'config', { updateScope: { mode: 'all' } });
  assert.equal(failSave.status, 500);
  assert.equal(await readFile(settings, 'utf8'), originalRaw);
  const stillPaused = await request('POST', 'run');
  assert.equal(stillPaused.body.ok, false);
  assert.deepEqual([queried, installed], [[], []]);

  // 提供合法 profile 后提交有效 updateScope，保留其他所有字段且不意外改写 profile。
  const yaml = 'packages:\n  - plugins/*\nminimumReleaseAge: 360\n';
  await writeFile(profile, yaml, 'utf8');
  const recovered = await request('POST', 'config', { updateScope: { mode: 'all' } });
  const expected = { ...brokenConfig, updateScope: defaultScope };
  assert.equal(recovered.status, 200);
  assert.deepEqual(recovered.body.config, expected);
  assert.deepEqual(await readConfigFile(settings), expected);
  assert.equal(await readFile(profile, 'utf8'), yaml);

  // 后续执行必须沿用保留下来的 autoApply=false（只查询不安装）。
  const afterRun = await request('POST', 'run');
  assert.equal(afterRun.body.ok, true);
  assert.deepEqual([queried, installed], [[eligible], []]);
});

for (const [label, disableResults, restoreResults, expected] of [
  [
    'disable returning failed and cancelled without changing state',
    {
      [busy]: { application: 'failed', changed: false, error: { code: 'BUSY_FAIL', diagnostic: 'disable failed result' } },
      [alsoBusy]: { application: 'cancelled', changed: false },
    },
    {},
    {
      disableOk: { [busy]: false, [alsoBusy]: false },
      restored: [],
      restartOk: false,
      states: { [busy]: true, [alsoBusy]: true, [other]: true, [excluded]: true, [inactive]: false },
      mustMention: ['disable failed result', 'cancelled'],
    },
  ],
  [
    'disable returning failed with changed=true triggers compensating restore',
    {
      [busy]: { application: 'failed', changed: true, error: { diagnostic: 'partial disable failed' } },
      [alsoBusy]: { application: 'cancelled', changed: false },
    },
    {
      [busy]: { application: 'applied', changed: true },
    },
    {
      disableOk: { [busy]: false, [alsoBusy]: false },
      restored: [busy],
      restartOk: true,
      states: { [busy]: true, [alsoBusy]: true, [other]: true, [excluded]: true, [inactive]: false },
      mustMention: ['partial disable failed'],
    },
  ],
  [
    'restore returning failed and cancelled continues restoring remaining bundles',
    {
      [busy]: { application: 'restart-required', changed: true },
      [alsoBusy]: { application: 'applied', changed: true },
    },
    {
      [busy]: { application: 'failed', error: { diagnostic: 'restore failed result' } },
      [alsoBusy]: { application: 'applied', changed: true },
    },
    {
      disableOk: { [busy]: true, [alsoBusy]: true },
      restored: [busy, alsoBusy],
      restartOk: true,
      states: { [busy]: false, [alsoBusy]: true, [other]: true, [excluded]: true, [inactive]: false },
      mustMention: ['restore failed result'],
    },
  ],
  [
    'restore returning cancelled records failure and continues restoring others',
    {
      [busy]: { application: 'applied', changed: true },
      [alsoBusy]: { application: 'applied', changed: true },
    },
    {
      [busy]: { application: 'cancelled', changed: false },
      [alsoBusy]: { application: 'applied', changed: true },
    },
    {
      disableOk: { [busy]: true, [alsoBusy]: true },
      restored: [busy, alsoBusy],
      restartOk: true,
      states: { [busy]: false, [alsoBusy]: true, [other]: true, [excluded]: true, [inactive]: false },
      mustMention: ['cancelled'],
    },
  ],
]) {
  test(`G2-R02 ChangeResult handling: ${label}`, async (t) => {
    const names = [busy, alsoBusy, other, excluded, inactive];
    const entries = names.map(name => ({ name, enabled: name !== inactive }));
    const { pm, queried, installed } = nativeHost(entries);
    const toggled = [];
    pm.setBundleEnabled = async (name, enabled) => {
      toggled.push([name, enabled]);
      const reply = enabled ? restoreResults[name] : disableResults[name];
      assert.ok(reply, `unexpected toggle ${name} -> ${enabled}`);
      if (reply.application === 'applied' || reply.application === 'restart-required' || reply.changed === true) {
        const entry = entries.find(item => item.name === name);
        entry.enabled = enabled;
      }
      return reply;
    };
    const { request } = await startHost(t, {
      autoApply: true,
      updateScope: { ...defaultScope, mode: 'enabled', excludeEnabled: true, exclude: [excluded] },
    }, { pm, previous: { failed: [busy, alsoBusy, excluded, inactive].map(name => ({ name, inUse: true })) } });
    assert.deepEqual((await request('POST', 'fix')).status, 200);
    const status = await waitFor('G2-R02 fix completion', async () => {
      const { body } = await request('GET', 'status');
      return body.fix?.startedAt && !body.fix.running && body;
    });
    const logs = (await request('GET', 'log')).body.entries;
    const diagnostics = JSON.stringify({ fix: status.fix, logs });
    const disableSteps = Object.fromEntries(
      status.fix.steps.filter(step => step.step === 'disable').map(step => [step.name, step.ok]),
    );
    const restoreCalls = toggled.filter(([, enabled]) => enabled).map(([name]) => name);
    const states = Object.fromEntries(entries.map(({ name, enabled }) => [name, enabled]));
    assert.deepEqual(disableSteps, expected.disableOk);
    assert.deepEqual(restoreCalls, expected.restored);
    assert.deepEqual(states, expected.states);
    assert.deepEqual(queried.filter(name => name === excluded || name === inactive), []);
    assert.deepEqual(installed.filter(name => name === excluded || name === inactive), []);
    if (label.includes('restore returning')) {
      const failedRestore = status.fix.steps.find(step => step.step === 'restore' && step.name === busy);
      assert.equal(failedRestore?.ok, false);
      assert.equal(failedRestore?.application, restoreResults[busy].application);
    }
    if (label.includes('without changing state')) {
      const restartStep = status.fix.steps.find(step => step.step === 'restart');
      assert.equal(restartStep?.ok, false);
    }
    for (const token of expected.mustMention) {
      assert.ok(diagnostics.includes(token), `expected diagnostics to include ${token}`);
    }
  });
}

test('G2-R03 fix snapshots full config (autoApply) across concurrent config save', async (t) => {
  const entries = [{ name: busy, enabled: true }, { name: other, enabled: true }];
  const { pm, queried, installed } = nativeHost(entries);
  const enteredList = deferred();
  const releaseList = deferred();
  let firstCall = true;
  const origList = pm.listBundles;
  pm.listBundles = async (opts) => {
    if (firstCall) {
      firstCall = false;
      enteredList.resolve();
      await releaseList.promise;
    }
    return origList(opts);
  };
  const toggled = [];
  pm.setBundleEnabled = async (name, enabled) => {
    toggled.push([name, enabled]);
    return { application: 'applied', changed: true };
  };
  const { request } = await startHost(t, {
    autoApply: false,
    updateScope: { ...defaultScope, mode: 'all' },
  }, { pm, previous: { failed: [{ name: busy, inUse: true }] } });

  const start = await request('POST', 'fix');
  assert.equal(start.status, 200);
  await enteredList.promise;

  // 修复中途把 autoApply 改为 true，当前修复轮必须仍按快照保持只检查。
  const save = await request('POST', 'config', { autoApply: true });
  assert.equal(save.status, 200);
  assert.equal(save.body.config.autoApply, true);
  releaseList.resolve();

  await waitFor('G2-R03 autoApply fix completion', async () => {
    const { body } = await request('GET', 'status');
    return body.fix?.startedAt && !body.fix.running && body;
  });
  assert.deepEqual([toggled, installed], [[], []]);
  assert.deepEqual([...queried].sort(), [busy, other].sort());

  // 下一轮普通检查必须生效新配置。
  const nextRun = await request('POST', 'run');
  assert.equal(nextRun.body.ok, true);
  assert.deepEqual([...installed].sort(), [busy, other].sort());
});

test('G2-R03 fix snapshots updateScope across concurrent config save', async (t) => {
  const entries = [{ name: busy, enabled: true }, { name: other, enabled: true }];
  const { pm, queried, installed } = nativeHost(entries);
  const enteredList = deferred();
  const releaseList = deferred();
  let firstCall = true;
  const origList = pm.listBundles;
  pm.listBundles = async (opts) => {
    if (firstCall) {
      firstCall = false;
      enteredList.resolve();
      await releaseList.promise;
    }
    return origList(opts);
  };
  pm.setBundleEnabled = async () => ({ application: 'applied', changed: true });
  const { request } = await startHost(t, {
    autoApply: true,
    updateScope: { ...defaultScope, mode: 'allowlist', include: [busy] },
  }, { pm, previous: { failed: [{ name: busy, inUse: true }] } });

  assert.equal((await request('POST', 'fix')).status, 200);
  await enteredList.promise;

  const save = await request('POST', 'config', {
    updateScope: { ...defaultScope, mode: 'allowlist', include: [other] },
  });
  assert.equal(save.status, 200);
  releaseList.resolve();

  const status = await waitFor('G2-R03 scope fix completion', async () => {
    const { body } = await request('GET', 'status');
    return body.fix?.startedAt && !body.fix.running && body;
  });
  assert.deepEqual([queried, installed], [[busy], [busy]]);
  assert.deepEqual(status.last?.scope, { mode: 'allowlist', eligible: 1, excluded: 1 });

  queried.length = 0;
  installed.length = 0;
  const nextRun = await request('POST', 'run');
  assert.equal(nextRun.body.ok, true);
  assert.deepEqual([queried, installed], [[other], [other]]);
  assert.deepEqual(nextRun.body.result?.scope, { mode: 'allowlist', eligible: 1, excluded: 1 });
});

test('G2-R04 check and fix are mutually exclusive across prepare, restore, and exception paths', async (t) => {
  const { pm, queried } = nativeHost([{ name: busy, enabled: true }]);
  const runEntered = deferred();
  const runRelease = deferred();
  let pauseListVersions = true;
  const origListVersions = pm.listVersions;
  pm.listVersions = async (name) => {
    if (pauseListVersions) {
      pauseListVersions = false;
      runEntered.resolve();
      await runRelease.promise;
    }
    return origListVersions(name);
  };
  const fixPrepareEntered = deferred();
  const fixPrepareRelease = deferred();
  let pausePrepare = false;
  const origListBundles = pm.listBundles;
  pm.listBundles = async (opts) => {
    if (pausePrepare) {
      pausePrepare = false;
      fixPrepareEntered.resolve();
      await fixPrepareRelease.promise;
    }
    return origListBundles(opts);
  };
  const fixRestoreEntered = deferred();
  const fixRestoreRelease = deferred();
  let pauseRestore = false;
  let throwRestore = false;
  pm.setBundleEnabled = async (_name, enabled) => {
    if (enabled && pauseRestore) {
      pauseRestore = false;
      fixRestoreEntered.resolve();
      await fixRestoreRelease.promise;
      if (throwRestore) {
        throwRestore = false;
        throw new Error('fixture restore boom');
      }
    }
    return { application: 'applied', changed: true };
  };
  const { request, settings } = await startHost(t, {
    autoApply: true,
    updateScope: { ...defaultScope, mode: 'all' },
  }, { pm, previous: { failed: [{ name: busy, inUse: true }] } });

  // 1) 普通检查进行时拒绝 /fix（409）。
  const runPromise = request('POST', 'run');
  await runEntered.promise;
  const fixDuringRun = await request('POST', 'fix');
  assert.equal(fixDuringRun.status, 409);
  runRelease.resolve();
  assert.equal((await runPromise).body.ok, true);

  // 第 1 步成功检查会覆盖 state.json；重新写入占用失败记录，确保第 2 步修复进入停用与恢复阶段。
  await writeFile(
    join(dirname(settings), 'state.json'),
    JSON.stringify({ lastResult: { failed: [{ name: busy, inUse: true }] } }),
  );

  // 2) 修复准备阶段拒绝 /run 与重复 /fix；恢复阶段拒绝 /run；异常结束后释放锁。
  pausePrepare = true;
  pauseRestore = true;
  throwRestore = true;
  const startFix = await request('POST', 'fix');
  assert.equal(startFix.status, 200);
  await fixPrepareEntered.promise;
  assert.equal((await request('POST', 'run')).body.skipped, '上一轮还没跑完');
  assert.equal((await request('POST', 'fix')).status, 409);
  fixPrepareRelease.resolve();

  await fixRestoreEntered.promise;
  assert.equal((await request('POST', 'run')).body.skipped, '上一轮还没跑完');
  fixRestoreRelease.resolve();

  await waitFor('G2-R04 fix release after restore error', async () => {
    const { body } = await request('GET', 'status');
    return body.fix?.startedAt && !body.fix.running && body;
  });

  // 3) 锁已释放，后续 /run 与 /fix 均可再次正常执行。
  queried.length = 0;
  const afterRun = await request('POST', 'run');
  assert.equal(afterRun.body.ok, true);
  assert.deepEqual(queried, [busy]);
  assert.equal((await request('POST', 'fix')).status, 200);
  await waitFor('G2-R04 final fix completion', async () => {
    const { body } = await request('GET', 'status');
    return body.fix?.startedAt && !body.fix.running && body;
  });
});

test('G2-R05 preview matches evaluateScope with zero side effects', async (t) => {
  const { evaluateScope } = await import('../lib/scope.mjs');
  const sideEffects = { listVersions: 0, updateBundle: 0, setBundleEnabled: 0 };
  const pm = {
    async listBundles() {
      return [
        { name: '@example/a', title: '插件 A', version: '1.0.0', enabled: false, installed: true, update: 'registry', meta: { internal: 1 } },
        { name: '@example/b', meta: { title: '插件 B' }, version: '2.0.0', enabled: true, installed: true, update: 'registry' },
        { name: '@example/u', version: '0.1.0', installed: true, update: 'registry' },
        { name: '@example/git-installed', version: '0.5.0', enabled: true, installed: true, update: 'git' },
      ];
    },
    async listVersions() { sideEffects.listVersions += 1; throw new Error('unexpected listVersions'); },
    async updateBundle() { sideEffects.updateBundle += 1; throw new Error('unexpected updateBundle'); },
    async setBundleEnabled() { sideEffects.setBundleEnabled += 1; throw new Error('unexpected setBundleEnabled'); },
  };
  const savedConfig = { ...CONFIG_DEFAULTS, updateScope: defaultScope };
  const { request, settings, profile } = await startHost(t, savedConfig, { pm });
  const yaml = 'packages:\n  - .\nminimumReleaseAge: 120\n';
  await writeFile(profile, yaml, 'utf8');
  const statePath = join(dirname(settings), 'state.json');
  const stateRaw = JSON.stringify({ lastResult: { checked: 1 } });
  await writeFile(statePath, stateRaw, 'utf8');
  const configBefore = await readFile(settings, 'utf8');

  const draft = {
    mode: 'enabled',
    includeEnabled: true,
    excludeEnabled: true,
    include: ['@example/a', '@example/u', '@example/git-installed', '@example/missing-in'],
    exclude: ['@example/b', '@example/missing-ex'],
  };
  const { status, body } = await request('POST', 'scope/preview', { updateScope: draft });
  assert.equal(status, 200);
  const expectedDecisions = evaluateScope([
    { name: '@example/a', enabled: false },
    { name: '@example/b', enabled: true },
    { name: '@example/u' },
  ], draft);
  assert.deepEqual(body, {
    ok: true,
    total: 3,
    included: 1,
    excluded: 2,
    plugins: [
      { name: '@example/a', title: '插件 A', version: '1.0.0', enabled: false, installed: true, included: expectedDecisions[0].included, reason: expectedDecisions[0].reason },
      { name: '@example/b', title: '插件 B', version: '2.0.0', enabled: true, installed: true, included: expectedDecisions[1].included, reason: expectedDecisions[1].reason },
      { name: '@example/u', title: '@example/u', version: '0.1.0', enabled: null, installed: true, included: expectedDecisions[2].included, reason: expectedDecisions[2].reason },
    ],
    uninstalled: [
      { name: '@example/missing-in', list: 'include', installed: false },
      { name: '@example/missing-ex', list: 'exclude', installed: false },
    ],
  });
  for (const plugin of body.plugins) {
    assert.deepEqual(Object.keys(plugin).sort(), ['enabled', 'included', 'installed', 'name', 'reason', 'title', 'version']);
  }
  assert.deepEqual(sideEffects, { listVersions: 0, updateBundle: 0, setBundleEnabled: 0 });
  assert.equal(await readFile(settings, 'utf8'), configBefore);
  assert.equal(await readFile(profile, 'utf8'), yaml);
  assert.equal(await readFile(statePath, 'utf8'), stateRaw);
  assert.deepEqual((await request('GET', 'status')).body.config.updateScope, defaultScope);
});

test('G2-R06 request parsing and bundle listing errors are surfaced explicitly', async (t) => {
  const { pm } = nativeHost([{ name: eligible, enabled: true }]);
  const { requestRaw, request, settings } = await startHost(t, { updateScope: defaultScope }, { pm });
  const originalRaw = await readFile(settings, 'utf8');
  const oversized = JSON.stringify({
    updateScope: {
      mode: 'allowlist',
      includeEnabled: false,
      excludeEnabled: false,
      include: Array.from({ length: 1500 }, (_, i) => `@example/plugin-with-long-package-name-${String(i).padStart(4, '0')}`),
      exclude: [],
    },
  });
  assert.ok(Buffer.byteLength(oversized, 'utf8') > 64 * 1024);

  for (const route of ['config', 'scope/preview']) {
    for (const [label, raw, expectedStatus] of [
      ['invalid JSON', '{invalid', 400],
      ['oversized JSON (>64KiB)', oversized, 413],
      ['non-object array JSON', '[]', 400],
      ['non-object null JSON', 'null', 400],
      ['non-object primitive JSON', '123', 400],
      ['invalid updateScope', JSON.stringify({ updateScope: { mode: 'bad' } }), 400],
      ['conflicting lists', JSON.stringify({ updateScope: { ...defaultScope, include: [eligible], exclude: [eligible] } }), 400],
    ]) {
      const reply = await requestRaw('POST', route, raw);
      assert.equal(reply.status, expectedStatus, `${route} ${label}`);
      assert.equal(reply.body.ok, false, `${route} ${label}`);
      assert.ok(typeof reply.body.error === 'string' && reply.body.error.length > 0, `${route} ${label}`);
      assert.equal(await readFile(settings, 'utf8'), originalRaw, `${route} ${label}`);
    }
    const failingStream = new Readable({
      read() {
        this.destroy(new Error('stream read boom'));
      },
    });
    const streamReply = await requestRaw('POST', route, failingStream);
    assert.equal(streamReply.status, 400, `${route} stream error`);
    assert.equal(streamReply.body.ok, false);
    assert.equal(await readFile(settings, 'utf8'), originalRaw);
  }

  // 合法空清单返回 200 且 total=0。
  pm.listBundles = async () => [];
  const emptyReply = await request('POST', 'scope/preview', { updateScope: defaultScope });
  assert.equal(emptyReply.status, 200);
  assert.deepEqual([emptyReply.body.total, emptyReply.body.included, emptyReply.body.excluded, emptyReply.body.plugins], [0, 0, 0, []]);

  // 非数组返回值不得伪装为空清单。
  pm.listBundles = async () => ({ bundles: [] });
  const nonArrayReply = await request('POST', 'scope/preview', { updateScope: defaultScope });
  assert.equal(nonArrayReply.status, 500);
  assert.equal(nonArrayReply.body.ok, false);

  // listBundles 抛错返回明确错误。
  pm.listBundles = async () => { throw new Error('listBundles failed'); };
  const throwReply = await request('POST', 'scope/preview', { updateScope: defaultScope });
  assert.equal(throwReply.status, 500);
  assert.equal(throwReply.body.ok, false);
  assert.match(throwReply.body.error, /listBundles failed/);

  // 缺少 pluginManager 返回 503。
  const noPm = await startHost(t, { updateScope: defaultScope }, {});
  const noPmReply = await noPm.request('POST', 'scope/preview', { updateScope: defaultScope });
  assert.equal(noPmReply.status, 503);
  assert.equal(noPmReply.body.ok, false);
});

// ------------------------------------------------------------ Green 2 第二轮返工回归测试（G2-R01A、G2-R01B、G2-R03A）

for (const [label, initialScope, patch] of [
  [
    'existing allowlist rejects conflicting partial blocklist update',
    { mode: 'enabled', includeEnabled: false, excludeEnabled: false, include: [eligible], exclude: [] },
    { updateScope: { mode: 'blocklist', exclude: [eligible] } },
  ],
  [
    'existing blocklist rejects conflicting partial allowlist update',
    { mode: 'enabled', includeEnabled: false, excludeEnabled: false, include: [], exclude: [eligible] },
    { updateScope: { mode: 'allowlist', include: [eligible] } },
  ],
]) {
  test(`G2-R01A ${label}`, async (t) => {
    const { pm } = nativeHost([{ name: eligible, enabled: true }, { name: excluded, enabled: true }]);
    const { request, settings, profile } = await startHost(t, { updateScope: initialScope }, { pm });
    const yaml = 'packages:\n  - .\nminimumReleaseAge: 180\n';
    await writeFile(profile, yaml, 'utf8');
    const originalRaw = await readFile(settings, 'utf8');

    const conflict = await request('POST', 'config', patch);
    assert.equal(conflict.status, 400);
    assert.equal(conflict.body.ok, false);
    assert.match(conflict.body.error || '', /冲突|不能同时/);
    assert.equal(await readFile(settings, 'utf8'), originalRaw);
    assert.deepEqual((await request('GET', 'status')).body.config.updateScope, initialScope);
    assert.equal(await readFile(profile, 'utf8'), yaml);
  });
}

test('G2-R01A valid partial scope update preserves the other list', async (t) => {
  const initialScope = { mode: 'enabled', includeEnabled: false, excludeEnabled: false, include: [eligible], exclude: [] };
  const { pm } = nativeHost([{ name: eligible, enabled: true }, { name: excluded, enabled: true }]);
  const { request, settings } = await startHost(t, { updateScope: initialScope }, { pm });
  const reply = await request('POST', 'config', { updateScope: { mode: 'blocklist', exclude: [excluded] } });
  const expected = { ...initialScope, mode: 'blocklist', exclude: [excluded] };
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body.config.updateScope, expected);
  assert.deepEqual((await readConfigFile(settings))?.updateScope, expected);
});

test('G2-R01B missing config file uses defaults and allows first save', async (t) => {
  const { pm } = nativeHost([{ name: eligible, enabled: true }]);
  const { request, settings } = await startHost(t, {}, {
    pm,
    setupFiles: async ({ settings: file }) => { await rm(file, { force: true }); },
  });
  assert.deepEqual((await request('GET', 'status')).body.config.updateScope, defaultScope);
  const saved = await request('POST', 'config', { updateScope: restricted });
  assert.equal(saved.status, 200);
  assert.deepEqual((await readConfigFile(settings))?.updateScope, restricted);
});

test('G2-R01B legacy config without updateScope defaults to all and keeps other settings', async (t) => {
  const { pm } = nativeHost([{ name: eligible, enabled: true }]);
  const legacy = { mode: 'daily', dailyAt: '08:15', enabled: false, autoApply: false };
  const { request } = await startHost(t, {}, {
    pm,
    setupFiles: async ({ settings: file }) => { await writeFile(file, JSON.stringify(legacy), 'utf8'); },
  });
  const conf = (await request('GET', 'status')).body.config;
  assert.deepEqual([conf.mode, conf.dailyAt, conf.enabled, conf.autoApply, conf.updateScope],
    ['daily', '08:15', false, false, defaultScope]);
});

for (const [label, rawContent] of [
  ['truncated JSON', '{"enabled":false,"autoApply":false,"updateScope":{'],
  ['empty file', ''],
  ['array root', '[]'],
  ['null root', 'null'],
  ['primitive root', '"bad"'],
]) {
  test(`G2-R01B unreadable config pauses updates and refuses overwrite: ${label}`, async (t) => {
    const entries = [{ name: eligible, enabled: true }, { name: excluded, enabled: true }];
    const { pm, queried, installed } = nativeHost(entries);
    const toggled = [];
    pm.setBundleEnabled = async (name, enabled) => {
      toggled.push([name, enabled]);
      return { application: 'applied', changed: true };
    };
    const { request, settings } = await startHost(t, {}, {
      pm,
      expectInvalid: true,
      previous: { failed: [{ name: eligible, inUse: true }] },
      setupFiles: async ({ settings: file }) => { await writeFile(file, rawContent, 'utf8'); },
    });

    const runReply = await request('POST', 'run');
    assert.equal(runReply.body.ok, false);
    assert.deepEqual([queried, installed, toggled], [[], [], []]);

    assert.equal((await request('POST', 'fix')).status, 200);
    await waitFor('G2-R01B fix failure log on broken config', async () => {
      const { body } = await request('GET', 'log');
      return body.entries.some(entry => entry.event === 'fix-failed');
    });
    assert.deepEqual([queried, installed, toggled], [[], [], []]);

    const saveReply = await request('POST', 'config', { updateScope: defaultScope });
    assert.equal(saveReply.status, 500);
    assert.equal(saveReply.body.ok, false);
    assert.equal(await readFile(settings, 'utf8'), rawContent);

    // 人工修复配置文件后，同一实例下次检查应重新读取并生效。
    await writeFile(settings, JSON.stringify({ updateScope: restricted }), 'utf8');
    const recoveredRun = await request('POST', 'run');
    assert.equal(recoveredRun.body.ok, true);
    assert.deepEqual([queried, installed], [[eligible], [eligible]]);
  });
}

test('G2-R01B truncated JSON startup has no unhandledRejection and recovers after repair', async (t) => {
  assert.match(process.execPath, /(?:^|[/\\])node(?:\.exe)?$/i);
  const { settings, env } = await integrationFiles(t, {});
  const truncated = '{"enabled":false,"autoApply":false,"updateScope":{';
  await writeFile(settings, truncated, 'utf8');
  const script = `
    import assert from 'node:assert/strict';
    import { readFile, writeFile } from 'node:fs/promises';
    import { Readable } from 'node:stream';
    import { setTimeout as delay } from 'node:timers/promises';
    import { apply } from ${JSON.stringify(new URL('../index.js', import.meta.url).href)};
    ${mountHost}
    ${nativeHost}
    ${waitFor}
    const rejected = [];
    const onReject = (error) => rejected.push(String(error));
    process.on('unhandledRejection', onReject);
    const http = [];
    globalThis.fetch = async (url) => { http.push(url); throw new Error('unexpected HTTP'); };
    const { pm, queried, installed } = nativeHost([
      { name: ${JSON.stringify(eligible)}, enabled: true },
      { name: '@example/outside', enabled: true },
    ]);
    const { request, dispose } = mountHost(pm, 0);
    try {
      await delay(1100);
      const invalidRun = await request('POST', 'run');
      const badSave = await request('POST', 'config', { updateScope: { mode: 'all' } });
      const stillRaw = await readFile(${JSON.stringify(settings)}, 'utf8');
      const badCalls = { http: [...http], queried: [...queried], installed: [...installed] };
      await writeFile(${JSON.stringify(settings)}, JSON.stringify({ updateScope: ${JSON.stringify(restricted)} }), 'utf8');
      const repaired = await request('POST', 'run');
      console.log(JSON.stringify({ rejected, invalidOk: invalidRun.body.ok, badSaveStatus: badSave.status, stillRaw, badCalls, queried, installed, repairedOk: repaired.body.ok }));
    } finally {
      dispose();
      process.off('unhandledRejection', onReject);
    }
  `;
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath, ['--unhandled-rejections=throw', '--input-type=module', '-e', script],
    { env: { ...process.env, ...env }, timeout: 12000, windowsHide: true },
  );
  assert.equal(stderr, '');
  const out = JSON.parse(stdout);
  assert.deepEqual(out, {
    rejected: [],
    invalidOk: false,
    badSaveStatus: 500,
    stillRaw: truncated,
    badCalls: { http: [], queried: [], installed: [] },
    queried: [eligible],
    installed: [eligible],
    repairedOk: true,
  });
});

test('G2-R01B config read failure (EISDIR) pauses updates and refuses overwrite', async (t) => {
  const { pm, queried, installed } = nativeHost([{ name: eligible, enabled: true }]);
  const { request, settings } = await startHost(t, {}, {
    pm,
    expectInvalid: true,
    setupFiles: async ({ settings: file }) => {
      await rm(file, { force: true });
      await mkdir(file);
    },
  });
  const runReply = await request('POST', 'run');
  assert.equal(runReply.body.ok, false);
  assert.deepEqual([queried, installed], [[], []]);
  const saveReply = await request('POST', 'config', { updateScope: defaultScope });
  assert.equal(saveReply.status, 500);
  assert.equal(saveReply.body.ok, false);

  await rm(settings, { recursive: true, force: true });
  await writeFile(settings, JSON.stringify({ updateScope: restricted }), 'utf8');
  const recovered = await request('POST', 'run');
  assert.equal(recovered.body.ok, true);
  assert.deepEqual([queried, installed], [[eligible], [eligible]]);
});

test('G2-R03A concurrent cooldown save during fix is not overwritten by stale snapshot', async (t) => {
  const entries = [{ name: busy, enabled: true }, { name: other, enabled: true }];
  const { pm, installed } = nativeHost(entries);
  const enteredList = deferred();
  const releaseList = deferred();
  let firstCall = true;
  const origList = pm.listBundles;
  pm.listBundles = async (opts) => {
    if (firstCall) {
      firstCall = false;
      enteredList.resolve();
      await releaseList.promise;
    }
    return origList(opts);
  };
  const toggled = [];
  pm.setBundleEnabled = async (name, enabled) => {
    toggled.push([name, enabled]);
    return { application: 'applied', changed: true };
  };
  const { request, settings, profile } = await startHost(t, {
    cooldownHours: 6,
    autoApply: false,
    updateScope: defaultScope,
  }, {
    pm,
    previous: { failed: [{ name: busy, inUse: true }] },
    setupFiles: async ({ profile: profilePath }) => {
      await writeFile(profilePath, 'packages:\n  - .\nminimumReleaseAge: 360\n', 'utf8');
    },
  });

  assert.equal((await request('POST', 'fix')).status, 200);
  await enteredList.promise;

  // 在修复持快照暂停期间保存新冷静期 12 小时（720 分钟）。
  const save = await request('POST', 'config', { cooldownHours: 12 });
  assert.equal(save.status, 200);
  assert.equal(save.body.config.cooldownHours, 12);
  assert.equal((await readConfigFile(settings))?.cooldownHours, 12);
  assert.match(await readFile(profile, 'utf8'), /minimumReleaseAge:\s*720\b/);

  releaseList.resolve();
  const status = await waitFor('G2-R03A fix completion', async () => {
    const { body } = await request('GET', 'status');
    return body.fix?.startedAt && !body.fix.running && body;
  });

  // 不执行任何下一轮 /run，直接检查三处冷静期一致性及只检查语义。
  assert.equal((await readConfigFile(settings))?.cooldownHours, 12);
  assert.equal(status.config?.cooldownHours, 12);
  assert.match(await readFile(profile, 'utf8'), /minimumReleaseAge:\s*720\b/);
  assert.deepEqual([toggled, installed], [[], []]);
  assert.equal(status.fix.steps.find(step => step.step === 'restart')?.ok, false);

  // 确认锁已释放。
  assert.equal((await request('POST', 'run')).body.ok, true);
});

// ------------------------------------------------------------ PR 审阅修复回归测试（R01、R02）

for (const [label, rawContent, isDir] of [
  ['truncated JSON', '{"enabled":false,"autoApply":false,"updateScope":{', false],
  ['empty file', '', false],
  ['array root', '[]', false],
  ['null root', 'null', false],
  ['read error (EISDIR)', null, true],
]) {
  test(`T-R01-A post-load disk corruption pauses updates and refuses overwrite: ${label}`, async (t) => {
    const entries = [{ name: eligible, enabled: true }, { name: excluded, enabled: true }];
    const { pm, queried, installed } = nativeHost(entries);
    const toggled = [];
    pm.setBundleEnabled = async (name, enabled) => {
      toggled.push([name, enabled]);
      return { application: 'applied', changed: true };
    };
    const { request, settings } = await startHost(t, { updateScope: defaultScope }, {
      pm,
      previous: { failed: [{ name: eligible, inUse: true }] },
    });

    const initialStatus = await request('GET', 'status');
    assert.equal(initialStatus.status, 200);
    assert.deepEqual(initialStatus.body.config?.updateScope, defaultScope);

    if (isDir) {
      await rm(settings, { force: true });
      await mkdir(settings);
    } else {
      await writeFile(settings, rawContent, 'utf8');
    }

    const brokenStatus = await request('GET', 'status');
    assert.equal(brokenStatus.status, 500);
    assert.equal(brokenStatus.body.ok, false);

    const runReply = await request('POST', 'run');
    assert.equal(runReply.body.ok, false);
    assert.deepEqual([queried, installed, toggled], [[], [], []]);

    const fixStart = await request('POST', 'fix');
    assert.equal(fixStart.status, 200);
    assert.equal(fixStart.body.started, true);
    await waitFor(`T-R01-A fix failure log (${label})`, async () => {
      const { body } = await request('GET', 'log');
      return body.entries.some(entry => entry.event === 'fix-failed');
    });
    assert.deepEqual([queried, installed, toggled], [[], [], []]);

    const saveReply = await request('POST', 'config', { updateScope: defaultScope });
    assert.equal(saveReply.status, 500);
    assert.equal(saveReply.body.ok, false);
    if (!isDir) {
      assert.equal(await readFile(settings, 'utf8'), rawContent);
    }

    if (isDir) {
      await rm(settings, { recursive: true, force: true });
    }
    await writeFile(settings, JSON.stringify({ updateScope: restricted }), 'utf8');
    const recoveredStatus = await request('GET', 'status');
    assert.equal(recoveredStatus.status, 200);
    assert.deepEqual(recoveredStatus.body.config?.updateScope, restricted);

    const recoveredRun = await request('POST', 'run');
    assert.equal(recoveredRun.body.ok, true);
    assert.deepEqual([queried, installed, toggled], [[eligible], [eligible], []]);
  });
}

test('T-R01-A post-load scope-only corruption recovers while preserving settings and rolling back on failure', async (t) => {
  const entries = [{ name: eligible, enabled: true }, { name: excluded, enabled: true }];
  const { pm, queried, installed } = nativeHost(entries);
  const toggled = [];
  pm.setBundleEnabled = async (name, enabled) => {
    toggled.push([name, enabled]);
    return { application: 'applied', changed: true };
  };
  const initialConfig = {
    mode: 'daily',
    dailyAt: '08:15',
    intervalHours: 12,
    popupEnabled: false,
    enabled: false,
    autoApply: false,
    cooldownHours: 6,
    updateScope: defaultScope,
  };
  const { request, settings, profile } = await startHost(t, initialConfig, {
    pm,
    previous: { failed: [{ name: eligible, inUse: true }] },
  });

  const initialStatus = await request('GET', 'status');
  assert.equal(initialStatus.status, 200);
  assert.deepEqual(initialStatus.body.config?.updateScope, defaultScope);

  const brokenRaw = JSON.stringify({ ...initialConfig, updateScope: { mode: 'invalid' } });
  await writeFile(settings, brokenRaw, 'utf8');

  const brokenStatus = await request('GET', 'status');
  assert.equal(brokenStatus.status, 500);
  assert.equal(brokenStatus.body.ok, false);

  const pausedRun = await request('POST', 'run');
  assert.equal(pausedRun.body.ok, false);
  assert.deepEqual([queried, installed, toggled], [[], [], []]);

  const fixStart = await request('POST', 'fix');
  assert.equal(fixStart.status, 200);
  assert.equal(fixStart.body.started, true);
  await waitFor('T-R01-A scope-only fix failure log', async () => {
    const { body } = await request('GET', 'log');
    return body.entries.some(entry => entry.event === 'fix-failed');
  });
  assert.deepEqual([queried, installed, toggled], [[], [], []]);

  for (const [label, patch] of [
    ['patch without updateScope', { enabled: true }],
    ['allowlist missing include', { updateScope: { mode: 'allowlist' } }],
    ['missing mode', { updateScope: { include: [eligible] } }],
  ]) {
    const reply = await request('POST', 'config', patch);
    assert.equal(reply.status, 400, label);
    assert.match(reply.body.error || '', scopeDiagnostic, label);
    assert.equal(await readFile(settings, 'utf8'), brokenRaw, label);
  }

  // 无 profile 文件时，写入失败必须回滚原损坏文件。
  const failSave = await request('POST', 'config', { updateScope: restricted });
  assert.equal(failSave.status, 500);
  assert.equal(await readFile(settings, 'utf8'), brokenRaw);
  const stillPaused = await request('POST', 'run');
  assert.equal(stillPaused.body.ok, false);
  assert.deepEqual([queried, installed, toggled], [[], [], []]);

  const yaml = 'packages:\n  - plugins/*\nminimumReleaseAge: 360\n';
  await writeFile(profile, yaml, 'utf8');
  const recovered = await request('POST', 'config', { updateScope: restricted });
  const expected = { ...initialConfig, updateScope: restricted };
  assert.equal(recovered.status, 200);
  assert.deepEqual(recovered.body.config, expected);
  assert.deepEqual(await readConfigFile(settings), expected);
  assert.equal(await readFile(profile, 'utf8'), yaml);

  const recoveredStatus = await request('GET', 'status');
  assert.equal(recoveredStatus.status, 200);
  assert.deepEqual(recoveredStatus.body.config, expected);

  const afterRun = await request('POST', 'run');
  assert.equal(afterRun.body.ok, true);
  assert.deepEqual([queried, installed, toggled], [[eligible], [], []]);
});

test('T-R01-B external valid narrowing after loading all limits next run and partial save', async (t) => {
  const { pm, queried, installed } = nativeHost([
    { name: eligible, enabled: true },
    { name: excluded, enabled: true },
  ]);
  const { request, settings } = await startHost(t, { updateScope: defaultScope, autoApply: true }, { pm });

  const initialStatus = await request('GET', 'status');
  assert.equal(initialStatus.status, 200);
  assert.deepEqual(initialStatus.body.config?.updateScope, defaultScope);

  await writeFile(settings, JSON.stringify({ ...CONFIG_DEFAULTS, autoApply: true, updateScope: restricted }), 'utf8');

  const narrowedStatus = await request('GET', 'status');
  assert.equal(narrowedStatus.status, 200);
  assert.deepEqual(narrowedStatus.body.config?.updateScope, restricted);

  const narrowedRun = await request('POST', 'run');
  assert.equal(narrowedRun.body.ok, true);
  assert.deepEqual([queried, installed], [[eligible], [eligible]]);
  assert.deepEqual(narrowedRun.body.result?.scope, { mode: 'allowlist', eligible: 1, excluded: 1 });

  const partialSave = await request('POST', 'config', { autoApply: false });
  assert.equal(partialSave.status, 200);
  assert.equal(partialSave.body.config?.autoApply, false);
  assert.deepEqual(partialSave.body.config?.updateScope, restricted);
  assert.deepEqual((await readConfigFile(settings))?.updateScope, restricted);

  queried.length = 0;
  installed.length = 0;
  const checkOnlyRun = await request('POST', 'run');
  assert.equal(checkOnlyRun.body.ok, true);
  assert.deepEqual([queried, installed], [[eligible], []]);
});

for (const [label, badValue] of [
  ['null', null],
  ['object', { bundles: [] }],
  ['string', 'bad-list'],
  ['undefined', undefined],
]) {
  test(`T-R02-A non-array listBundles during check fails visibly: ${label}`, async (t) => {
    const { pm, queried, installed } = nativeHost([{ name: eligible, enabled: true }]);
    const origList = pm.listBundles;
    let returnBad = true;
    pm.listBundles = async (opts) => (returnBad ? badValue : origList(opts));
    const toggled = [];
    pm.setBundleEnabled = async (name, enabled) => {
      toggled.push([name, enabled]);
      return { application: 'applied', changed: true };
    };
    const { request } = await startHost(t, { updateScope: defaultScope }, { pm });

    const runReply = await request('POST', 'run');
    assert.equal(runReply.body.ok, false);
    assert.match(runReply.body.error || '', /非数组/);
    assert.match(runReply.body.result?.note || '', /非数组/);
    assert.deepEqual([queried, installed, toggled], [[], [], []]);

    const status = await request('GET', 'status');
    assert.equal(status.body.state?.lastDay, null);
    const logs = (await request('GET', 'log')).body.entries;
    assert.ok(logs.some(entry => entry.event === 'check-failed' && /非数组/.test(entry.message || '')));

    returnBad = false;
    const recoveredRun = await request('POST', 'run');
    assert.equal(recoveredRun.body.ok, true);
    assert.deepEqual([queried, installed], [[eligible], [eligible]]);
  });
}

for (const [label, badValue] of [
  ['null', null],
  ['object', { bundles: [] }],
]) {
  test(`T-R02-A non-array listBundles during fix prepare fails without disabling: ${label}`, async (t) => {
    const entries = [{ name: busy, enabled: true }, { name: other, enabled: true }];
    const { pm, queried, installed } = nativeHost(entries);
    const origList = pm.listBundles;
    let callCount = 0;
    pm.listBundles = async (opts) => {
      callCount += 1;
      return callCount === 1 ? badValue : origList(opts);
    };
    const toggled = [];
    pm.setBundleEnabled = async (name, enabled) => {
      toggled.push([name, enabled]);
      const entry = entries.find(item => item.name === name);
      if (entry) entry.enabled = enabled;
      return { application: 'applied', changed: true };
    };
    const { request } = await startHost(t, { updateScope: defaultScope }, {
      pm,
      previous: { failed: [{ name: busy, inUse: true }] },
    });

    const start = await request('POST', 'fix');
    assert.deepEqual([start.status, start.body.started], [200, true]);
    const status = await waitFor(`T-R02-A fix prepare completion (${label})`, async () => {
      const { body } = await request('GET', 'status');
      return body.fix?.done && !body.fix.running && body;
    });
    assert.match(status.fix.error || '', /非数组/);
    assert.deepEqual(status.fix.steps, []);
    assert.deepEqual([toggled, queried, installed], [[], [], []]);
    assert.deepEqual(Object.fromEntries(entries.map(({ name, enabled }) => [name, enabled])), {
      [busy]: true,
      [other]: true,
    });
    assert.equal(status.state?.lastDay, null);
    const logs = (await request('GET', 'log')).body.entries;
    assert.ok(logs.some(entry => entry.event === 'fix-failed' && /非数组/.test(entry.message || '')));

    const nextRun = await request('POST', 'run');
    assert.equal(nextRun.body.ok, true);
    assert.deepEqual([...queried].sort(), [busy, other].sort());
    assert.deepEqual([...installed].sort(), [busy, other].sort());
  });
}

for (const [label, badValue] of [
  ['null', null],
  ['object', { bundles: [] }],
]) {
  test(`T-R02-A non-array listBundles during fix post-disable rerun restores bundle and releases lock: ${label}`, async (t) => {
    const entries = [
      { name: busy, enabled: true },
      { name: other, enabled: true },
      { name: inactive, enabled: false },
    ];
    const { pm, queried, installed } = nativeHost(entries);
    const origList = pm.listBundles;
    let callCount = 0;
    pm.listBundles = async (opts) => {
      callCount += 1;
      return callCount === 2 ? badValue : origList(opts);
    };
    const toggled = [];
    pm.setBundleEnabled = async (name, enabled) => {
      toggled.push([name, enabled]);
      const entry = entries.find(item => item.name === name);
      if (entry) entry.enabled = enabled;
      return { application: 'applied', changed: true };
    };
    const { request } = await startHost(t, { updateScope: { ...defaultScope, mode: 'enabled' } }, {
      pm,
      previous: { failed: [{ name: busy, inUse: true }] },
    });

    const start = await request('POST', 'fix');
    assert.deepEqual([start.status, start.body.started], [200, true]);
    const status = await waitFor(`T-R02-A fix rerun completion (${label})`, async () => {
      const { body } = await request('GET', 'status');
      return body.fix?.done && !body.fix.running && body;
    });
    assert.match(status.fix.error || '', /非数组/);
    const disableStep = status.fix.steps.find(step => step.step === 'disable' && step.name === busy);
    const updateStep = status.fix.steps.find(step => step.step === 'update');
    const restoreStep = status.fix.steps.find(step => step.step === 'restore' && step.name === busy);
    assert.equal(disableStep?.ok, true);
    assert.equal(updateStep?.ok, false);
    assert.match(updateStep?.error || '', /非数组/);
    assert.equal(restoreStep?.ok, true);
    assert.deepEqual(toggled, [[busy, false], [busy, true]]);
    assert.deepEqual(Object.fromEntries(entries.map(({ name, enabled }) => [name, enabled])), {
      [busy]: true,
      [other]: true,
      [inactive]: false,
    });
    assert.deepEqual([queried, installed], [[], []]);
    assert.equal(status.state?.lastDay, null);
    assert.match(status.last?.note || '', /非数组/);

    const nextRun = await request('POST', 'run');
    assert.equal(nextRun.body.ok, true);
    assert.deepEqual([...queried].sort(), [busy, other].sort());
    assert.deepEqual([...installed].sort(), [busy, other].sort());
  });
}

test('T-R02-B valid empty array listBundles completes normally with zero side effects', async (t) => {
  const { pm, queried, installed } = nativeHost([]);
  const toggled = [];
  pm.setBundleEnabled = async (name, enabled) => {
    toggled.push([name, enabled]);
    return { application: 'applied', changed: true };
  };
  const { request } = await startHost(t, { updateScope: defaultScope }, {
    pm,
    previous: { failed: [{ name: busy, inUse: true }] },
  });

  const runReply = await request('POST', 'run');
  assert.equal(runReply.body.ok, true);
  assert.equal(runReply.body.error, null);
  assert.deepEqual([runReply.body.result?.checked, runReply.body.result?.updatable], [0, 0]);
  assert.deepEqual([queried, installed, toggled], [[], [], []]);
  assert.ok((await request('GET', 'status')).body.state?.lastDay);

  const start = await request('POST', 'fix');
  assert.deepEqual([start.status, start.body.started], [200, true]);
  const status = await waitFor('T-R02-B empty fix completion', async () => {
    const { body } = await request('GET', 'status');
    return body.fix?.done && !body.fix.running && body;
  });
  assert.equal(status.fix.error, null);
  assert.equal(status.fix.steps.find(step => step.step === 'update')?.ok, true);
  assert.equal(status.fix.steps.some(step => step.step === 'disable' || step.step === 'restore'), false);
  assert.deepEqual([queried, installed, toggled], [[], [], []]);
});

test('T-R01-01 post-load missing config file (ENOENT) pauses updates, refuses overwrite, and recovers after restore', async (t) => {
  const entries = [{ name: eligible, enabled: true }, { name: excluded, enabled: true }];
  const { pm, queried, installed } = nativeHost(entries);
  const toggled = [];
  pm.setBundleEnabled = async (name, enabled) => {
    toggled.push([name, enabled]);
    return { application: 'applied', changed: true };
  };
  const initialConfig = { enabled: false, autoApply: false, updateScope: restricted };
  const { request, settings } = await startHost(t, initialConfig, {
    pm,
    previous: { failed: [{ name: eligible, inUse: true }] },
  });

  const initialStatus = await request('GET', 'status');
  assert.equal(initialStatus.status, 200);
  assert.equal(initialStatus.body.config?.enabled, false);
  assert.equal(initialStatus.body.config?.autoApply, false);
  assert.deepEqual(initialStatus.body.config?.updateScope, restricted);

  await rm(settings, { force: true });

  const missingStatus = await request('GET', 'status');
  assert.equal(missingStatus.status, 500);
  assert.equal(missingStatus.body.ok, false);
  assert.match(missingStatus.body.error || '', /丢失|移走|不存在/);

  const runReply = await request('POST', 'run');
  assert.equal(runReply.body.ok, false);
  assert.deepEqual([queried, installed, toggled], [[], [], []]);

  const fixStart = await request('POST', 'fix');
  assert.equal(fixStart.status, 200);
  assert.equal(fixStart.body.started, true);
  await waitFor('T-R01-01 fix failure log on missing config', async () => {
    const { body } = await request('GET', 'log');
    return body.entries.some(entry => entry.event === 'fix-failed');
  });
  assert.deepEqual([queried, installed, toggled], [[], [], []]);

  const saveReply = await request('POST', 'config', { updateScope: defaultScope });
  assert.equal(saveReply.status, 500);
  assert.equal(saveReply.body.ok, false);
  await assert.rejects(() => readFile(settings, 'utf8'), { code: 'ENOENT' });

  await writeFile(settings, JSON.stringify({ ...CONFIG_DEFAULTS, ...initialConfig }), 'utf8');
  const recoveredStatus = await request('GET', 'status');
  assert.equal(recoveredStatus.status, 200);
  assert.equal(recoveredStatus.body.config?.enabled, false);
  assert.equal(recoveredStatus.body.config?.autoApply, false);
  assert.deepEqual(recoveredStatus.body.config?.updateScope, restricted);

  const recoveredRun = await request('POST', 'run');
  assert.equal(recoveredRun.body.ok, true);
  assert.deepEqual([queried, installed, toggled], [[eligible], [], []]);
});

test('T-R01-01 first-run missing config becomes protected once saved and later removed', async (t) => {
  const entries = [{ name: eligible, enabled: true }, { name: excluded, enabled: true }];
  const { pm, queried, installed } = nativeHost(entries);
  const { request, settings } = await startHost(t, {}, {
    pm,
    setupFiles: async ({ settings: file }) => { await rm(file, { force: true }); },
  });

  const initialStatus = await request('GET', 'status');
  assert.equal(initialStatus.status, 200);
  assert.deepEqual(initialStatus.body.config?.updateScope, defaultScope);

  const saved = await request('POST', 'config', { updateScope: restricted });
  assert.equal(saved.status, 200);

  await rm(settings, { force: true });

  const missingStatus = await request('GET', 'status');
  assert.equal(missingStatus.status, 500);
  assert.equal(missingStatus.body.ok, false);

  const runReply = await request('POST', 'run');
  assert.equal(runReply.body.ok, false);
  const saveReply = await request('POST', 'config', { autoApply: false });
  assert.equal(saveReply.status, 500);
  assert.equal(saveReply.body.ok, false);
  assert.deepEqual([queried, installed], [[], []]);
  await assert.rejects(() => readFile(settings, 'utf8'), { code: 'ENOENT' });

  await writeFile(settings, JSON.stringify({ updateScope: restricted }), 'utf8');
  const recoveredStatus = await request('GET', 'status');
  assert.equal(recoveredStatus.status, 200);
  assert.deepEqual(recoveredStatus.body.config?.updateScope, restricted);
  const recoveredRun = await request('POST', 'run');
  assert.equal(recoveredRun.body.ok, true);
  assert.deepEqual([queried, installed], [[eligible], [eligible]]);
});
