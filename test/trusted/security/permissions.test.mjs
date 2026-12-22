import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryPermissions } from '../../../src/trusted/permissions/memory-permissions.mjs';
import { createHostPermissionRegistry } from '../../../src/trusted/permissions/host-permissions.mjs';
import { createMemoryKv } from '../../../src/trusted/security/memory-kv.mjs';
import { TrustError } from '../../../src/trusted/security/errors.mjs';

test('host permission registry never requests or removes permissions during construction', async () => {
  const memory = createMemoryPermissions();
  const registry = createHostPermissionRegistry({
    permissions: memory.api,
    fixedHosts: ['https://api.openai.com', 'https://api.deepseek.com'],
  });
  assert.deepEqual(memory.calls, { contains: [], request: [], remove: [] });
  assert.deepEqual(registry.fixedOrigins, [
    'https://api.openai.com',
    'https://api.deepseek.com',
  ]);

  const fixed = await registry.getStatus('https://api.openai.com');
  assert.equal(fixed.fixed, true);
  assert.equal(fixed.granted, true);
  assert.equal(fixed.decision, 'fixed');
  assert.equal(memory.calls.request.length, 0);
  assert.equal(memory.calls.remove.length, 0);
});

test('insecure localhost is denied unless explicitly approved and never widens other hosts', async () => {
  const strictMemory = createMemoryPermissions();
  const strict = createHostPermissionRegistry({ permissions: strictMemory.api });
  await assert.rejects(
    strict.request('http://localhost', { userGesture: true }),
    (error) => error instanceof TrustError && error.code === 'INVALID_ORIGIN',
  );
  assert.equal(strictMemory.calls.request.length, 0);

  const localMemory = createMemoryPermissions();
  const local = createHostPermissionRegistry({
    permissions: localMemory.api,
    allowInsecureLocalhost: true,
  });
  const granted = await local.request('http://localhost:80/v1', { userGesture: true });
  assert.equal(granted.granted, true);
  assert.equal(granted.origin, 'http://localhost');
  assert.equal(granted.pattern, 'http://localhost/*');

  for (const origin of [
    'http://example.com',
    'http://127.0.0.1:8080',
    'https://localhost:8443',
    'http://localhost.evil.example',
  ]) {
    await assert.rejects(
      local.request(origin, { userGesture: true }),
      (error) => error instanceof TrustError && error.code === 'INVALID_ORIGIN',
    );
  }
  assert.equal(localMemory.calls.request.length, 1);
});

test('external browser revocation is observed live and cannot be reused', async () => {
  const memory = createMemoryPermissions();
  const registry = createHostPermissionRegistry({ permissions: memory.api });
  const origin = 'https://api.example.com';
  await registry.request(origin, { userGesture: true });
  assert.equal(await registry.isAuthorized(origin), true);

  memory.revoke('https://api.example.com/*');
  assert.equal(await registry.isAuthorized(origin), false);
  assert.equal(await registry.assertAuthorized(origin).then(() => true, (error) => error.code), 'PERMISSION_DENIED');
  const status = await registry.getStatus(origin);
  assert.equal(status.granted, false);
  assert.equal(status.decision, 'revoked');

  const removed = await registry.handlePermissionRemoved(['https://api.example.com/*']);
  assert.equal(removed, 1);
  assert.equal((await registry.getStatus(origin)).decision, 'revoked');
});

test('known statuses cover fixed hosts and previously requested origins only', async () => {
  const memory = createMemoryPermissions();
  const registry = createHostPermissionRegistry({
    permissions: memory.api,
    fixedHosts: ['https://api.openai.com'],
  });
  await registry.request('https://api.example.com', { userGesture: true });
  const statuses = await registry.getKnownStatuses();
  const byOrigin = Object.fromEntries(statuses.map((status) => [status.origin, status]));
  assert.deepEqual(Object.keys(byOrigin).sort(), [
    'https://api.example.com',
    'https://api.openai.com',
  ]);
  assert.equal(byOrigin['https://api.openai.com'].decision, 'fixed');
  assert.equal(byOrigin['https://api.example.com'].decision, 'granted');
});

test('permission adapter failures fail closed without granting access', async () => {
  const failingApi = {
    async contains() {
      throw new Error('permissions backend unavailable');
    },
    async request() {
      return true;
    },
    async remove() {
      throw new Error('permissions backend unavailable');
    },
  };
  const registry = createHostPermissionRegistry({ permissions: failingApi });
  const result = await registry.request('https://api.example.com', { userGesture: true });
  assert.equal(result.granted, false);
  assert.equal(result.denied, true);
  assert.equal(result.reason, 'not_granted');
  assert.equal(await registry.isAuthorized('https://api.example.com'), false);
  const status = await registry.getStatus('https://api.example.com');
  assert.equal(status.granted, false);
  assert.equal(status.decision, 'denied');
  assert.equal(status.reason, 'not_granted');
  assert.equal(await registry.assertAuthorized('https://api.example.com').then(() => true, (error) => error.code), 'PERMISSION_DENIED');
});

test('origin normalization canonicalizes case and default ports but rejects ambiguous forms', async () => {
  const memory = createMemoryPermissions();
  const registry = createHostPermissionRegistry({ permissions: memory.api });
  const result = await registry.request('https://API.Example.COM:443/v1', { userGesture: true });
  assert.equal(result.origin, 'https://api.example.com');
  assert.equal(result.pattern, 'https://api.example.com/*');

  for (const origin of [
    'https://api.example.com.',
    'https://api..example.com',
    'https://api.example.com:9443',
    'https://api.example.com/v1?next=https://evil.example',
    'https://api.example.com#fragment',
  ]) {
    await assert.rejects(
      registry.request(origin, { userGesture: true }),
      (error) => error instanceof TrustError && error.code === 'INVALID_ORIGIN',
    );
  }
});

test('fresh registry records removal events without re-granting and skips wildcards or fixed hosts', async () => {
  const memory = createMemoryPermissions();
  const registry = createHostPermissionRegistry({
    permissions: memory.api,
    fixedHosts: ['https://api.openai.com'],
  });
  const removed = await registry.handlePermissionRemoved([
    'https://api.example.com/*',
    'https://API.Example.COM/*',
    'https://*.wildcard.example/*',
    '<all_urls>',
    'https://api.openai.com/*',
    'http://insecure.example/*',
  ]);
  assert.equal(removed, 1);

  const status = await registry.getStatus('https://api.example.com');
  assert.equal(status.granted, false);
  assert.equal(status.fixed, false);
  assert.equal(status.decision, 'revoked');

  const fixedStatus = await registry.getStatus('https://api.openai.com');
  assert.equal(fixedStatus.granted, true);
  assert.equal(fixedStatus.decision, 'fixed');

  const known = await registry.getKnownStatuses();
  const byOrigin = Object.fromEntries(known.map((entry) => [entry.origin, entry]));
  assert.deepEqual(Object.keys(byOrigin).sort(), [
    'https://api.example.com',
    'https://api.openai.com',
  ]);
  assert.equal(byOrigin['https://api.example.com'].decision, 'revoked');
});

test('permission decisions and revocations persist across simulated service-worker restarts', async () => {
  const kv = createMemoryKv();
  const memory = createMemoryPermissions({ onRequest: async (origins) => !origins[0].includes('denied') });
  const first = createHostPermissionRegistry({
    permissions: memory.api,
    kv,
    fixedHosts: ['https://api.openai.com'],
  });

  await first.request('https://api.granted.example', { userGesture: true });
  await first.request('https://api.denied.example', { userGesture: true });
  await first.handlePermissionRemoved(['https://api.removed-cold.example/*']);

  // Simulate external browser revocation + service-worker restart (fresh registry instance)
  memory.revoke('https://api.granted.example/*');
  const restarted = createHostPermissionRegistry({
    permissions: memory.api,
    kv,
    fixedHosts: ['https://api.openai.com'],
  });

  assert.equal((await restarted.getStatus('https://api.granted.example')).decision, 'revoked');
  assert.equal((await restarted.getStatus('https://api.denied.example')).decision, 'denied');
  assert.equal((await restarted.getStatus('https://api.denied.example')).reason, 'user_denied');
  assert.equal((await restarted.getStatus('https://api.removed-cold.example')).decision, 'revoked');
  assert.equal((await restarted.getStatus('https://api.never-seen.example')).decision, 'unknown');
  assert.equal(await restarted.isAuthorized('https://api.granted.example'), false);

  const known = await restarted.getKnownStatuses();
  const origins = known.map((entry) => entry.origin).sort();
  assert.deepEqual(origins, [
    'https://api.denied.example',
    'https://api.granted.example',
    'https://api.openai.com',
    'https://api.removed-cold.example',
  ]);
});
