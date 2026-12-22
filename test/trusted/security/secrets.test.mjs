import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryKv } from '../../../src/trusted/security/memory-kv.mjs';
import {
  createSecretVault,
  createTrustedExtensionContext,
} from '../../../src/trusted/secrets/secret-vault.mjs';
import { createConnectionTestService } from '../../../src/trusted/secrets/connection-test.mjs';
import { createSettingsStore } from '../../../src/trusted/settings/settings-store.mjs';
import { createMemoryPermissions } from '../../../src/trusted/permissions/memory-permissions.mjs';
import { createHostPermissionRegistry } from '../../../src/trusted/permissions/host-permissions.mjs';
import { TrustError } from '../../../src/trusted/security/errors.mjs';
import { createClock } from './helpers.mjs';

const FAKE_SECRET = ['fake', 'test', 'key', 'deepseek', '0001'].join('-');

function setup() {
  const kv = createMemoryKv();
  const clock = createClock(1_000);
  const context = createTrustedExtensionContext();
  const vault = createSecretVault({ kv, clock, context });
  return { kv, clock, context, vault };
}

test('creating a vault or reading a secret outside the trusted context is denied', async () => {
  const kv = createMemoryKv();
  const clock = createClock();
  assert.throws(
    () => createSecretVault({ kv, clock, context: { role: 'site' } }),
    (error) => error.code === 'SECRET_ACCESS_DENIED',
  );
  assert.throws(
    () => createSecretVault({ kv, clock }),
    (error) => error.code === 'SECRET_ACCESS_DENIED',
  );

  const trusted = createTrustedExtensionContext();
  const vault = createSecretVault({ kv, clock, context: trusted });
  await vault.setSecret('deepseek', FAKE_SECRET);
  await assert.rejects(
    vault.readSecret('deepseek', { role: 'site' }),
    (error) => error.code === 'SECRET_ACCESS_DENIED',
  );
  await assert.rejects(
    vault.setSecret('deepseek', 'another-fake-secret', { role: 'site' }),
    (error) => error.code === 'SECRET_ACCESS_DENIED',
  );
  await assert.rejects(
    vault.clearSecret('deepseek', { role: 'site' }),
    (error) => error.code === 'SECRET_ACCESS_DENIED',
  );
});

test('secret status never echoes the key and replace/clear follow explicit lifecycle', async () => {
  const { vault, kv, clock } = setup();
  const status = await vault.setSecret('deepseek', FAKE_SECRET);
  assert.deepEqual(status, {
    providerId: 'deepseek',
    configured: true,
    updatedAt: 1_000,
  });
  assert.equal(JSON.stringify(status).includes(FAKE_SECRET), false);
  assert.equal('value' in status, false);
  assert.equal('last4' in status, false);

  const readStatus = await vault.getStatus('deepseek');
  assert.deepEqual(readStatus, status);
  assert.equal((await vault.readSecret('deepseek')), FAKE_SECRET);

  clock.advance(25);
  const replacement = 'fake-test-key-deepseek-0002';
  const replaced = await vault.setSecret('deepseek', replacement);
  assert.equal(replaced.updatedAt, 1_025);
  assert.equal(await vault.readSecret('deepseek'), replacement);
  assert.equal(vault.redact(`failed with ${replacement}`).includes(replacement), false);

  const cleared = await vault.clearSecret('deepseek');
  assert.deepEqual(cleared, {
    providerId: 'deepseek',
    configured: false,
    cleared: true,
  });
  const missing = await vault.getStatus('deepseek');
  assert.deepEqual(missing, { providerId: 'deepseek', configured: false });
  await assert.rejects(
    vault.readSecret('deepseek'),
    (error) => error.code === 'SECRET_NOT_CONFIGURED',
  );
  assert.deepEqual(await vault.clearSecret('deepseek'), {
    providerId: 'deepseek',
    configured: false,
    cleared: false,
  });
  assert.equal(JSON.stringify(kv.dump()).includes(replacement), false);
});

test('secret validation rejects empty, whitespace, control and oversized values without echoing them', async () => {
  const { vault } = setup();
  for (const [value, expectedCode] of [
    ['', 'INVALID_PAYLOAD'],
    ['  padded-secret  ', 'INVALID_PAYLOAD'],
    ['bad\nsecret', 'INVALID_PAYLOAD'],
    ['x'.repeat(5_000), 'OVERSIZED_MESSAGE'],
    [12345, 'INVALID_PAYLOAD'],
  ]) {
    await assert.rejects(vault.setSecret('openai', value), (error) => {
      assert.equal(error.code, expectedCode);
      if (String(value).length > 0) {
        assert.equal(String(error.message).includes(String(value)), false);
      }
      return true;
    });
  }
  await assert.rejects(vault.setSecret('../escape', 'x'), (error) => error.code === 'INVALID_PAYLOAD');
});

test('secret records stay separated from public settings storage', async () => {
  const { vault, kv } = setup();
  const settingsStore = createSettingsStore({
    kv,
    clock: createClock(),
    siteVisibleKeys: ['enabled'],
  });
  await vault.setSecret('deepseek', FAKE_SECRET);
  await settingsStore.commit({ enabled: true });

  const dump = kv.dump();
  const settingKey = Object.keys(dump).find((key) => key.includes('settings'));
  const secretKey = Object.keys(dump).find((key) => key.includes('secrets'));
  assert.ok(settingKey);
  assert.ok(secretKey);
  assert.notEqual(settingKey, secretKey);
  assert.equal(dump[settingKey].includes(FAKE_SECRET), false);
  await assert.rejects(
    settingsStore.commit({ apiKey: FAKE_SECRET }),
    (error) => error.code === 'FORBIDDEN_FIELD',
  );
  assert.equal((await settingsStore.getSnapshot()).settings.apiKey, undefined);
});

test('connection tests read credentials only in-process and return sanitized status', async () => {
  const { vault, kv } = setup();
  await vault.setSecret('deepseek', FAKE_SECRET);
  const seen = [];
  const service = createConnectionTestService({
    vault,
    clock: createClock(2_000),
    probe: async (request) => {
      seen.push(request);
    },
  });
  const result = await service.run({
    providerId: 'deepseek',
    model: 'deepseek-chat',
    sample: 'Hello',
  });
  assert.deepEqual(result, {
    ok: true,
    providerId: 'deepseek',
    checkedAt: 2_000,
    model: 'deepseek-chat',
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].secret, FAKE_SECRET);
  assert.equal(JSON.stringify(result).includes(FAKE_SECRET), false);
  assert.equal(JSON.stringify(kv.dump()).includes('"cache"'), false);
});

test('connection test failures map known errors and scrub leaked credentials', async () => {
  const { vault } = setup();
  await vault.setSecret('openai', FAKE_SECRET);
  const service = createConnectionTestService({
    vault,
    clock: createClock(2_100),
    probe: async () => {
      const error = new Error(`401 from provider using ${FAKE_SECRET} and Bearer abcdef123456`);
      error.code = 'AUTH';
      throw error;
    },
  });
  const result = await service.run({ providerId: 'openai' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'AUTH');
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(FAKE_SECRET), false);
  assert.equal(serialized.includes('abcdef123456'), false);
  assert.equal(serialized.includes('[REDACTED]'), true);
  assert.equal('stack' in result.error, false);
  assert.equal('cause' in result.error, false);
});

test('connection tests work for keyless providers and refuse unknown payload fields', async () => {
  const { vault } = setup();
  let observedSecret = 'unset';
  const service = createConnectionTestService({
    vault,
    clock: createClock(),
    probe: async ({ secret }) => {
      observedSecret = secret;
    },
  });
  const ok = await service.run({ providerId: 'google' });
  assert.equal(ok.ok, true);
  assert.equal(observedSecret, undefined);
  await assert.rejects(
    service.run({ providerId: 'openai', apiKey: 'should-not-be-here' }),
    (error) => error.code === 'FORBIDDEN_FIELD',
  );
  await assert.rejects(
    service.run({ providerId: 'openai', baseUrl: 'http://api.example.com' }),
    (error) => error.code === 'INVALID_PAYLOAD',
  );
});

test('corrupt secret records fail closed for reads but remain clearable', async () => {
  const { vault, kv } = setup();
  const secretKey = Object.keys(kv.dump()).length === 0
    ? 'trusted.secrets.v1.openai'
    : Object.keys(kv.dump())[0];
  await kv.compareAndSet(secretKey, null, 'not-json');
  const status = await vault.getStatus('openai');
  assert.deepEqual(status, { providerId: 'openai', configured: false, corrupt: true });
  await assert.rejects(
    vault.readSecret('openai'),
    (error) => error.code === 'SECRET_STORE_CORRUPT',
  );
  const cleared = await vault.clearSecret('openai');
  assert.equal(cleared.cleared, true);
});

test('concurrent credential writes from two trusted vault instances do not corrupt or lose the record', async () => {
  const { kv, clock, vault } = setup();
  const secondVault = createSecretVault({
    kv,
    clock,
    context: createTrustedExtensionContext(),
  });
  const firstValue = 'fake-concurrent-key-0001';
  const secondValue = 'fake-concurrent-key-0002';
  const results = await Promise.all([
    vault.setSecret('openai', firstValue),
    secondVault.setSecret('openai', secondValue),
  ]);
  assert.equal(results.every((result) => result.configured === true), true);
  const finalValue = await vault.readSecret('openai');
  assert.equal([firstValue, secondValue].includes(finalValue), true);
  assert.equal((await vault.getStatus('openai')).configured, true);
});

test('a newly created vault can read and redact an existing stored credential', async () => {
  const { kv, clock, vault } = setup();
  await vault.setSecret('deepseek', FAKE_SECRET);
  const reloaded = createSecretVault({
    kv,
    clock,
    context: createTrustedExtensionContext(),
  });
  assert.equal(await reloaded.readSecret('deepseek'), FAKE_SECRET);
  assert.equal(reloaded.redact(`error with ${FAKE_SECRET}`).includes(FAKE_SECRET), false);
  assert.equal(JSON.stringify(await reloaded.getStatus('deepseek')).includes(FAKE_SECRET), false);
});

test('compare-and-set exhaustion fails credential writes without storing partial data', async () => {
  const base = createMemoryKv();
  const kv = {
    getRaw: (key) => base.getRaw(key),
    compareAndSet: async () => false,
  };
  const vault = createSecretVault({
    kv,
    clock: createClock(),
    context: createTrustedExtensionContext(),
    maxRetries: 2,
  });
  await assert.rejects(
    vault.setSecret('openai', FAKE_SECRET),
    (error) => error.code === 'SECRET_WRITE_FAILED',
  );
  assert.deepEqual(base.dump(), {});
  assert.deepEqual(await vault.getStatus('openai'), {
    providerId: 'openai',
    configured: false,
  });
});

test('connection test boundary refuses custom baseUrl without permission authorization before reading secrets or probing', async () => {
  const { vault, clock } = setup();
  await vault.setSecret('openai', FAKE_SECRET);
  const readCalls = [];
  const probeCalls = [];
  const trackedVault = {
    ...vault,
    readSecret: async (providerId, context) => {
      readCalls.push(providerId);
      return vault.readSecret(providerId, context);
    },
  };
  const customBaseUrl = 'https://custom.api.example/v1';

  // No permissions registry injected -> UNAVAILABLE
  const withoutPermissions = createConnectionTestService({
    vault: trackedVault,
    clock,
    probe: async (request) => probeCalls.push(request),
  });
  await assert.rejects(
    withoutPermissions.run({ providerId: 'openai', baseUrl: customBaseUrl }),
    (error) => error instanceof TrustError && error.code === 'UNAVAILABLE',
  );
  assert.equal(readCalls.length, 0);
  assert.equal(probeCalls.length, 0);

  // With permissions registry: unapproved custom host -> PERMISSION_DENIED
  const memoryPermissions = createMemoryPermissions();
  const permissions = createHostPermissionRegistry({
    permissions: memoryPermissions.api,
    fixedHosts: ['https://api.openai.com'],
    clock,
  });
  const withPermissions = createConnectionTestService({
    vault: trackedVault,
    permissions,
    clock,
    probe: async (request) => probeCalls.push(request),
  });
  await assert.rejects(
    withPermissions.run({ providerId: 'openai', baseUrl: customBaseUrl }),
    (error) => error instanceof TrustError && error.code === 'PERMISSION_DENIED',
  );
  assert.equal(readCalls.length, 0);
  assert.equal(probeCalls.length, 0);

  // Non-default port rejected before secret read or probe
  await assert.rejects(
    withPermissions.run({ providerId: 'openai', baseUrl: 'https://custom.api.example:8443/v1' }),
    (error) => error instanceof TrustError && error.code === 'INVALID_ORIGIN',
  );
  assert.equal(readCalls.length, 0);
  assert.equal(probeCalls.length, 0);

  // Granted custom host succeeds
  await permissions.request('https://custom.api.example', { userGesture: true });
  const ok = await withPermissions.run({ providerId: 'openai', baseUrl: customBaseUrl });
  assert.equal(ok.ok, true);
  assert.equal(readCalls.length, 1);
  assert.equal(probeCalls.length, 1);
  assert.equal(probeCalls[0].baseUrl, customBaseUrl);
  assert.equal(probeCalls[0].secret, FAKE_SECRET);

  // Revoked custom host -> PERMISSION_DENIED, zero new secret reads or probes
  await permissions.revoke('https://custom.api.example');
  await assert.rejects(
    withPermissions.run({ providerId: 'openai', baseUrl: customBaseUrl }),
    (error) => error instanceof TrustError && error.code === 'PERMISSION_DENIED',
  );
  assert.equal(readCalls.length, 1);
  assert.equal(probeCalls.length, 1);
});
