import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { apply } from '../index.js';

// Only the host services are simulated. Use the plugin's real routes and state file.
async function host(t, { timer, hmr = true } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-auto-update-'));
  const dir = join(home, 'auto-update');
  const env = process.env;
  const disposers = [];
  const dispose = () => disposers.splice(0).forEach((fn) => fn());
  t.after(async () => {
    dispose();
    process.env = env;
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  });
  process.env = { ...env, DSH_HOME: home, DSH_PROFILE_DIR: join(home, 'profile') };
  await mkdir(dir);
  const mode = timer === 'tick' ? 'interval' : 'startup';
  await writeFile(join(dir, 'config.json'), JSON.stringify({ mode }));

  const executing = new AsyncLocalStorage();
  const service = {
    executing,
    async runExclusive(fn) {
      if (executing.getStore()) throw new Error('HMR transactions cannot be nested');
      return executing.run(true, fn);
    },
  };
  let outcomes = { pkg: 'applied' };
  const pm = {
    listBundles: () => Object.keys(outcomes).map((name) => ({ name, version: '1.0.0', update: 'registry' })),
    listVersions: () => ({ status: 'listed', versions: [{ version: '1.1.0', bundle: true }] }),
    async updateBundle(name) {
      const update = () => ({ result: { application: outcomes[name], version: '1.1.0' } });
      try {
        return hmr ? await service.runExclusive(update) : update();
      } catch (error) {
        return { result: { application: 'failed', error: { code: 'operation-error', diagnostic: error.message } } };
      }
    },
  };
  let handler;
  const ctx = {
    get: (key) => key === 'hmr' && hmr ? service : undefined,
    inject(keys, fn) {
      if (keys.includes('pluginManager')) fn({ pluginManager: pm });
    },
    effect(fn) {
      const cleanup = fn();
      if (cleanup) disposers.push(cleanup);
    },
    webServer: { register(route) { handler = route.handler; } },
    tools: { register() {} },
  };
  function mount(start) {
    const load = () => start(ctx, { delaySeconds: 600 });
    return hmr ? service.runExclusive(load) : load();
  }

  // Shorten just the selected timer. A real Node timer captures the ALS store at registration.
  const { setTimeout, setInterval } = globalThis;
  // Gate execution on config.json loading, keeping the timer's own async context.
  let ready;
  const armed = new Promise((resolve) => { ready = resolve; });
  if (timer === 'boot') globalThis.setTimeout = (fn) => setTimeout(() => armed.then(fn), 5);
  if (timer === 'tick') globalThis.setInterval = (fn) => {
    const id = setInterval(() => {
      clearInterval(id);
      armed.then(fn);
    }, 5);
    return id;
  };
  try {
    await mount(apply);
  } finally {
    Object.assign(globalThis, { setTimeout, setInterval });
  }
  async function request(path) {
    const req = { method: path === 'run' ? 'POST' : 'GET', url: '/dsh-auto-update/' + path };
    const res = { writeHead(code) { this.code = code; }, end(data) { this.body = JSON.parse(data); } };
    await handler(req, res, { principal: { kind: 'owner' } });
    assert.equal(res.code, 200);
    return res.body;
  }
  async function waitForConfig() {
    const deadline = Date.now() + 5000;
    while (!(await request('status')).config) {
      assert.ok(Date.now() < deadline, 'configuration did not load');
      await wait(10);
    }
  }
  await waitForConfig();
  ready();
  return {
    pm,
    request,
    state: async () => JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')),
    run(next) { outcomes = next; return request('run'); },
    async reload() {
      dispose();
      const fresh = await import('../index.js?hot-reload');
      await mount(fresh.apply);
      await waitForConfig();
    },
  };
}

for (const [id, timer, hmr] of [['T1', 'boot', true], ['T1', 'tick', true], ['T2', 'boot', false]]) {
  test(id + ' ' + timer + ' installs ' + (hmr ? 'after HMR' : 'without HMR'), async (t) => {
    const app = await host(t, { timer, hmr });
    const deadline = Date.now() + 5000;
    while (!(await app.request('log')).entries.some((entry) => entry.event === 'checked')) {
      assert.ok(Date.now() < deadline, 'scheduled round did not finish');
      await wait(10);
    }
    const { lastResult } = await app.state();
    assert.equal(lastResult.reason, timer);
    assert.deepEqual(lastResult.failed, []);
    assert.deepEqual(lastResult.applied.map((item) => item.name), ['pkg']);
  });
}

test('T3 only restart-required installs belong in the restart list', async (t) => {
  const app = await host(t);
  const { result } = await app.run({ hot: 'applied', cold: 'restart-required', pinned: 'overridden' });
  assert.equal(result.applied.length, 3);
  assert.deepEqual(result.pendingRefresh, ['cold']);
  assert.deepEqual((await app.state()).pendingRefresh, ['cold']);
});

test('T4 preserve outstanding restarts until the same package is applied', async (t) => {
  const app = await host(t);
  const pending = ['one', 'two'];
  await app.run({ one: 'restart-required', two: 'restart-required' });
  for (const round of [{}, { one: 'failed' }, { one: 'overridden' }, { two: 'restart-required' }]) {
    await app.run(round);
    assert.deepEqual((await app.state()).pendingRefresh.sort(), pending);
  }
  await app.run({ one: 'applied' });
  assert.deepEqual((await app.state()).pendingRefresh, ['two']);
  assert.deepEqual((await app.request('status')).state.pendingRefresh, ['two']);
});

test('T5 reloading the plugin in the same process preserves outstanding restarts', async (t) => {
  const app = await host(t);
  await app.run({ pkg: 'restart-required' });
  await app.reload();
  await app.run({});
  assert.deepEqual((await app.state()).pendingRefresh, ['pkg']);
});

test('T5 a restarted process reports no stale restart before its first check', async (t) => {
  const app = await host(t);
  await app.run({ pkg: 'restart-required' });
  assert.deepEqual((await app.state()).pendingRefresh, ['pkg']);
  // A second Node process opens the same temporary home and reads status before boot.
  const child = `
    import { apply } from ${JSON.stringify(new URL('../index.js', import.meta.url).href)};
    let handler;
    apply({ effect: fn => fn(), inject() {}, tools: { register() {} },
      webServer: { register(route) { handler = route.handler; } } }, { delaySeconds: 600 });
    await handler({ method: 'GET', url: '/dsh-auto-update/status' },
      { writeHead() {}, end: body => console.log(body) }, { principal: { kind: 'owner' } });
  `;
  const status = execFileSync(process.execPath, ['--input-type=module', '-e', child], { encoding: 'utf8', timeout: 5000 });
  assert.deepEqual(JSON.parse(status).state.pendingRefresh, []);
});

test('T6 manual checks report installed, failed and concurrent skipped results', async (t) => {
  const app = await host(t);
  const list = app.pm.listBundles;
  let concurrent;
  app.pm.listBundles = async () => {
    app.pm.listBundles = list;
    concurrent = await app.request('run');
    return list();
  };
  const { result } = await app.run({ good: 'applied', bad: 'failed' });
  assert.equal(result.reason, 'manual');
  assert.deepEqual(result.applied.map((item) => item.name), ['good']);
  assert.equal(result.failed[0].name, 'bad');
  assert.ok(result.failed[0].message);
  assert.ok(concurrent.skipped);
  assert.equal(concurrent.result, null);
});
