import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseCooldownMinutes,
  readProfileCooldown,
  resolveProfileDir,
  writeProfileCooldown,
} from '../lib/profile.mjs';

async function workspace(content) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-auto-update-profile-'));
  if (content !== undefined) await writeFile(join(dir, 'pnpm-workspace.yaml'), content, 'utf8');
  return dir;
}

test('resolveProfileDir prefers DSH_PROFILE_DIR and treats its second argument as DSH home', () => {
  assert.equal(resolveProfileDir({ DSH_PROFILE_DIR: 'C:\\x\\profile' }, 'C:\\Users\\x\\.dsh'), 'C:\\x\\profile');
  assert.equal(
    resolveProfileDir({ DSH_HOME: 'C:\\x\\.dsh', DSH_PROFILE: 'web' }, 'C:\\home'),
    join('C:\\x\\.dsh', 'profiles', 'web'),
  );
  assert.equal(resolveProfileDir({ DSH_PROFILE: 'desktop' }, 'C:\\Users\\x\\.dsh'), join('C:\\Users\\x\\.dsh', 'profiles', 'desktop'));
});

test('T2 resolveProfileDir finds the only web workspace without profile variables', async (t) => {
  const home = await workspace();
  t.after(() => rm(home, { recursive: true, force: true }));
  const web = join(home, 'profiles', 'web');
  await mkdir(web, { recursive: true });
  await writeFile(join(web, 'pnpm-workspace.yaml'), 'packages: []\n');
  assert.equal(resolveProfileDir({ DSH_HOME: home }), web);
});

test('parseCooldownMinutes reads top-level numeric setting only', () => {
  assert.equal(parseCooldownMinutes('minimumReleaseAge: 360\n'), 360);
  assert.equal(parseCooldownMinutes('  minimumReleaseAge: 30\n'), null);
  assert.equal(parseCooldownMinutes('minimumReleaseAge: 0 # off\n'), 0);
  assert.equal(parseCooldownMinutes('minimumReleaseAge: "90"\n'), 90);
  assert.equal(parseCooldownMinutes('minimumReleaseAge: nope\n'), null);
});

test('writeProfileCooldown preserves other content, CRLF, BOM and comment', async () => {
  const original = '\uFEFFpackages:\r\n  - .\r\nminimumReleaseAge: 360 # 6 hours\r\nallowBuilds:\r\n  foo: true\r\n';
  const dir = await workspace(original);
  try {
    const result = await writeProfileCooldown(dir, 45);
    assert.equal(result.changed, true);
    assert.equal(result.before, 360);
    assert.equal(result.after, 45);
    const text = await readFile(join(dir, 'pnpm-workspace.yaml'), 'utf8');
    assert.equal(
      text,
      '\uFEFFpackages:\r\n  - .\r\nminimumReleaseAge: 45 # 6 hours\r\nallowBuilds:\r\n  foo: true\r\n',
    );
    const second = await writeProfileCooldown(dir, 45);
    assert.equal(second.changed, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('writeProfileCooldown appends missing setting and reads it back', async () => {
  const dir = await workspace('packages:\n  - .\n');
  try {
    const before = await readProfileCooldown(dir);
    assert.equal(before.configured, false);
    assert.equal(before.effectiveMinutes, 1440);
    await writeProfileCooldown(dir, 120);
    const after = await readProfileCooldown(dir);
    assert.equal(after.configured, true);
    assert.equal(after.effectiveMinutes, 120);
    assert.equal(await readFile(join(dir, 'pnpm-workspace.yaml'), 'utf8'), 'packages:\n  - .\nminimumReleaseAge: 120\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('writeProfileCooldown refuses a missing profile file', async () => {
  const dir = await workspace();
  try {
    await assert.rejects(() => writeProfileCooldown(dir, 60), /找不到当前 profile/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
