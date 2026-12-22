import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryKv } from '../../../src/trusted/security/memory-kv.mjs';
import { createSettingsStore } from '../../../src/trusted/settings/settings-store.mjs';
import { TrustError } from '../../../src/trusted/security/errors.mjs';
import { createClock } from './helpers.mjs';

function setup(overrides = {}) {
  const kv = overrides.kv ?? createMemoryKv();
  const clock = createClock(1_000);
  const store = createSettingsStore({
    kv,
    clock,
    siteVisibleKeys: overrides.siteVisibleKeys ?? ['enabled', 'targetLang'],
    validate: overrides.validate,
  });
  return { kv, clock, store };
}

test('settings snapshots start unversioned and commit atomically with a new version', async () => {
  const { store, clock } = setup();
  const initial = await store.getSnapshot();
  assert.deepEqual(initial, { version: 0, updatedAt: 0, settings: {} });

  const seen = [];
  const unsubscribe = store.subscribe((snapshot) => seen.push(snapshot));
  const first = await store.commit({ enabled: true, targetLang: 'zh-CN' });
  assert.equal(first.version, 1);
  assert.equal(first.updatedAt, clock.now());
  assert.deepEqual(first.settings, { enabled: true, targetLang: 'zh-CN' });
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.settings), true);
  assert.deepEqual(seen, [first]);

  const noOp = await store.commit({ enabled: true });
  assert.equal(noOp.version, 1);
  assert.equal(noOp.updatedAt, 1_000);
  assert.equal(seen.length, 1);

  unsubscribe();
  clock.advance(50);
  const second = await store.commit({ targetLang: 'en' });
  assert.equal(second.version, 2);
  assert.equal(second.updatedAt, 1_050);
  assert.equal(seen.length, 1);
});

test('settings reject secrets, endpoints and nested forbidden fields without changing state', async () => {
  const { store, kv } = setup();
  for (const patch of [
    { apiKey: 'not-a-real-key' },
    { baseUrl: 'https://api.example.com/v1' },
    { customEndpoint: 'https://api.example.com' },
    { ui: { apiKey: 'nested' } },
    { providerCredentials: { token: 'nested' } },
  ]) {
    await assert.rejects(store.commit(patch), (error) => {
      assert.ok(error instanceof TrustError);
      assert.equal(error.code, 'FORBIDDEN_FIELD');
      return true;
    });
  }
  assert.deepEqual(await store.getSnapshot(), { version: 0, updatedAt: 0, settings: {} });
  assert.deepEqual(kv.dump(), {});
  assert.throws(
    () => createSettingsStore({
      kv,
      clock: createClock(),
      siteVisibleKeys: ['enabled', 'apiKey'],
    }),
    TypeError,
  );
});

test('settings validation runs against the merged snapshot and failures do not commit', async () => {
  const { store, kv } = setup({
    validate(next) {
      if (next.fontSize !== undefined && (next.fontSize < 12 || next.fontSize > 72)) {
        throw new TrustError('SETTINGS_INVALID', 'Font size is out of range.');
      }
      return next;
    },
  });
  await store.commit({ fontSize: 24 });
  await assert.rejects(
    store.commit({ fontSize: 200 }),
    (error) => error.code === 'SETTINGS_INVALID',
  );
  const snapshot = await store.getSnapshot();
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.settings.fontSize, 24);
  assert.equal(Object.keys(kv.dump()).length, 1);
});

test('baseVersion conflicts are reported and concurrent commits serialize', async () => {
  const { store } = setup();
  await store.commit({ enabled: true });
  await assert.rejects(
    store.commit({ targetLang: 'en' }, { baseVersion: 0 }),
    (error) => error.code === 'SETTINGS_CONFLICT',
  );

  const results = await Promise.all([
    store.commit({ targetLang: 'en' }),
    store.commit({ fontSize: 22 }),
  ]);
  assert.deepEqual(results.map((snapshot) => snapshot.version), [2, 3]);
  const final = await store.getSnapshot();
  assert.equal(final.version, 3);
  assert.deepEqual(final.settings, {
    enabled: true,
    targetLang: 'en',
    fontSize: 22,
  });
});

test('compare-and-set retries prevent lost updates across store instances', async () => {
  const kv = createMemoryKv();
  const clock = createClock();
  const validate = undefined;
  const first = createSettingsStore({ kv, clock, validate });
  const second = createSettingsStore({ kv, clock, validate });

  await Promise.all([first.commit({ enabled: true }), second.commit({ targetLang: 'en' })]);
  const final = await first.getSnapshot();
  assert.equal(final.version, 2);
  assert.deepEqual(final.settings, { enabled: true, targetLang: 'en' });
});

test('site projection is an explicit allowlist and never carries secret fields', async () => {
  const { store } = setup({ siteVisibleKeys: ['enabled', 'targetLang', 'provider'] });
  const snapshot = await store.commit({
    enabled: true,
    targetLang: 'zh-CN',
    provider: 'deepseek',
    model: 'deepseek-chat',
  });
  const projected = store.projectForSite(snapshot);
  assert.deepEqual(projected, {
    version: 1,
    updatedAt: 1_000,
    settings: { enabled: true, targetLang: 'zh-CN', provider: 'deepseek' },
  });
  assert.equal('model' in projected.settings, false);
  assert.equal(JSON.stringify(projected).includes('apiKey'), false);
  assert.equal(Object.isFrozen(projected.settings), true);
});

test('corrupt or secret-bearing stored snapshots are rejected fail-closed', async () => {
  const kv = createMemoryKv();
  const clock = createClock();
  const store = createSettingsStore({ kv, clock });
  const key = store.storageKey;
  await kv.compareAndSet(key, null, '{"version":1,"updatedAt":1,"settings":{"apiKey":"leak"}}');
  await assert.rejects(store.getSnapshot(), (error) => error.code === 'FORBIDDEN_FIELD');

  await kv.compareAndSet(
    key,
    '{"version":1,"updatedAt":1,"settings":{"apiKey":"leak"}}',
    'not-json',
  );
  await assert.rejects(store.getSnapshot(), (error) => error.code === 'SETTINGS_CORRUPT');
});

test('oversized settings snapshots are rejected before publication', async () => {
  const kv = createMemoryKv();
  const store = createSettingsStore({
    kv,
    clock: createClock(),
    maxSettingsBytes: 128,
  });
  await assert.rejects(
    store.commit({ big: 'x'.repeat(500) }),
    (error) => error.code === 'OVERSIZED_SETTINGS',
  );
  assert.equal((await store.getSnapshot()).version, 0);
});

test('compare-and-set exhaustion fails without publishing or notifying', async () => {
  const base = createMemoryKv();
  const kv = {
    getRaw: (key) => base.getRaw(key),
    compareAndSet: async () => false,
  };
  const store = createSettingsStore({ kv, clock: createClock(), maxRetries: 2 });
  let notifications = 0;
  store.subscribe(() => {
    notifications += 1;
  });
  await assert.rejects(
    store.commit({ enabled: true }),
    (error) => error.code === 'SETTINGS_COMMIT_FAILED',
  );
  assert.equal(notifications, 0);
  assert.deepEqual(await store.getSnapshot(), { version: 0, updatedAt: 0, settings: {} });
  assert.deepEqual(base.dump(), {});
});

test('listener errors do not roll back a committed snapshot or block other listeners', async () => {
  const { store } = setup();
  store.subscribe(() => {
    throw new Error('listener failure');
  });
  let observed = null;
  store.subscribe((snapshot) => {
    observed = snapshot;
  });
  const committed = await store.commit({ enabled: true });
  assert.equal(committed.version, 1);
  assert.deepEqual(observed, committed);
  assert.equal((await store.getSnapshot()).settings.enabled, true);
});

test('invalid validator output is rejected without a version bump', async () => {
  const { store } = setup({
    validate() {
      return null;
    },
  });
  await assert.rejects(
    store.commit({ enabled: true }),
    (error) => error.code === 'SETTINGS_INVALID',
  );
  assert.equal((await store.getSnapshot()).version, 0);
});

test('site projection is fail-closed when no public keys are allowlisted', async () => {
  const kv = createMemoryKv();
  const store = createSettingsStore({ kv, clock: createClock() });
  const snapshot = await store.commit({
    enabled: true,
    provider: 'deepseek',
    targetLang: 'zh-CN',
  });
  const projected = store.projectForSite(snapshot);
  assert.deepEqual(projected, { version: 1, updatedAt: 1_000, settings: {} });
});
