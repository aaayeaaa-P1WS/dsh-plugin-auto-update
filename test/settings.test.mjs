import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setImmediate as flush } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { apply } from '../index.js';

const client = await readFile(new URL('../client.js', import.meta.url), 'utf8');

// Mount only the settings slot. Capture the actual fetch URLs and submitted JSON.
async function settings(baseURI, cooldownHours = null) {
  const requests = [], posts = [], state = [];
  let page, cursor, input, save, mounted = false;
  const react = {
    useState(initial) {
      const i = cursor++;
      if (!(i in state)) state[i] = initial;
      return [state[i], (v) => { state[i] = typeof v === 'function' ? v(state[i]) : v; }];
    },
    useCallback: (fn) => fn,
    useEffect(fn) { if (!mounted) fn(); },
    createElement(tag, props, ...children) {
      if (tag === 'input' && props.max === 720) input = props;
      if (tag === 'button' && children.includes('保存')) save = props.onClick;
    },
  };
  const slots = {
    inject(name, register) { if (name === 'settings.section') register(); },
    register(_, component) { page = component; },
  };
  const document = { baseURI };
  const window = { document, location: new URL(baseURI), __ModuleLoader__: {
    load({ factory }) { factory(() => react).apply({ slots }); },
  } };
  async function fetch(path, init) {
    requests.push(new URL(path, baseURI).href);
    if (init.method === 'POST') {
      const body = JSON.parse(init.body);
      posts.push(body.cooldownHours);
      cooldownHours = body.cooldownHours;
    }
    return { ok: true, json: async () => ({ config: { cooldownHours }, cooldown: { hours: 24 } }) };
  }
  runInNewContext(client, { window, document, URL, fetch });
  function render() {
    cursor = 0;
    page();
    mounted = true;
  }
  render();
  await flush();
  render();
  return {
    requests, posts,
    async submit(value) {
      if (value !== undefined) {
        input.onChange({ target: { value } });
        render();
      }
      save();
      await flush();
      render();
    },
  };
}

test('T1 settings requests retain the gateway prefix and log query', async () => {
  for (const base of ['https://host/', 'https://host/app/dsh/']) {
    const ui = await settings(base);
    await ui.submit('12');
    for (const path of ['status', 'log?limit=40', 'config']) {
      assert.ok(ui.requests.includes(base + 'dsh-auto-update/' + path), ui.requests.join(', '));
    }
  }
});

test('T4 settings distinguish untouched, cleared, zero and invalid cooldowns', async () => {
  const results = [];
  for (const [initial, value] of [[null, undefined], [12, ''], [null, '0'], [null, '12'], [null, '-1'], [null, '721']]) {
    const ui = await settings('https://host/', initial);
    await ui.submit(value);
    if (value === '') await ui.submit(); // Save again after a null response.
    results.push(ui.posts);
  }
  assert.deepEqual(results, [[null], [null, null], [0], [12], [], []]);
});

// Exercise the registered owner route without starting a server or an update.
async function configRoute(t, profiles, host) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-settings-'));
  const dir = (name) => join(home, 'profiles', name);
  const yaml = (name) => join(dir(name), 'pnpm-workspace.yaml');
  const cleanup = [];
  const env = process.env;
  t.after(async () => {
    process.env = env;
    for (const dispose of cleanup) dispose();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  });
  for (const name of profiles) {
    await mkdir(dir(name), { recursive: true });
    await writeFile(yaml(name), 'minimumReleaseAge: 60\n');
  }
  let handler;
  process.env = { ...env, DSH_HOME: home, DSH_PROFILE: '', DSH_PROFILE_DIR: host ? dir('desktop') : '' };
  apply({
    get: (key) => key === 'profileContext' && host ? { dir: dir(host) } : undefined,
    inject() {},
    effect(fn) {
      const dispose = fn();
      if (dispose) cleanup.push(dispose);
    },
    webServer: { register(route) { handler = route.handler; } },
    tools: { register() {} },
  });
  async function save(body) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    req.method = 'POST';
    req.url = '/dsh-auto-update/config';
    const res = { writeHead(status) { this.status = status; }, end(data) { this.body = JSON.parse(data); } };
    await handler(req, res, { principal: { kind: 'owner' } });
    return res;
  }
  return {
    save,
    config: async () => JSON.parse(await readFile(join(home, 'auto-update', 'config.json'), 'utf8')),
    profile: (name) => readFile(yaml(name), 'utf8'),
  };
}

test('T2 host profile takes precedence over an explicit desktop environment', async (t) => {
  const api = await configRoute(t, ['desktop', 'web'], 'web');
  assert.equal((await api.save({ cooldownHours: 12 })).status, 200);
  assert.equal(await api.profile('web'), 'minimumReleaseAge: 720\n');
  assert.equal(await api.profile('desktop'), 'minimumReleaseAge: 60\n');
});

test('T3 ambiguous profiles must not be modified', async (t) => {
  const api = await configRoute(t, ['desktop', 'web']);
  const response = await api.save({ cooldownHours: 12 });
  assert.equal(await api.profile('desktop'), 'minimumReleaseAge: 60\n');
  assert.equal(await api.profile('web'), 'minimumReleaseAge: 60\n');
  assert.equal(response.body.ok, false);
});

test('T5 missing workspace allows ordinary saves and rolls back failed cooldown changes', async (t) => {
  const api = await configRoute(t, []);
  assert.equal((await api.save({ popupEnabled: false, cooldownHours: null })).status, 200);
  const before = await api.config();
  assert.equal(before.popupEnabled, false);
  assert.equal(before.cooldownHours, null);
  const failed = await api.save({ popupEnabled: true, cooldownHours: 12 });
  assert.equal(failed.body.ok, false);
  assert.deepEqual(await api.config(), before);
});
