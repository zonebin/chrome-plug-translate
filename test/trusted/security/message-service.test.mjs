import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryKv } from '../../../src/trusted/security/memory-kv.mjs';
import { createSettingsStore } from '../../../src/trusted/settings/settings-store.mjs';
import {
  createSecretVault,
  createTrustedExtensionContext,
} from '../../../src/trusted/secrets/secret-vault.mjs';
import { createConnectionTestService } from '../../../src/trusted/secrets/connection-test.mjs';
import { createHostPermissionRegistry } from '../../../src/trusted/permissions/host-permissions.mjs';
import { createMemoryPermissions } from '../../../src/trusted/permissions/memory-permissions.mjs';
import { createLeaseManager } from '../../../src/trusted/security/leases.mjs';
import { createMessageService } from '../../../src/trusted/security/message-service.mjs';
import {
  MESSAGE_TYPES,
  buildEnvelope,
} from '../../../src/trusted/security/protocol.mjs';
import { resolveSenderContext } from '../../../src/trusted/security/sender-context.mjs';
import {
  createClock,
  createIds,
  createSenderPolicy,
  extensionSender,
  siteSender,
} from './helpers.mjs';

const FAKE_SECRET = ['fake', 'key', 'openai', '0001'].join('-');

function setup(overrides = {}) {
  const kv = createMemoryKv();
  const clock = createClock(1_000);
  const policy = createSenderPolicy();
  const settingsStore = createSettingsStore({
    kv,
    clock,
    siteVisibleKeys: ['enabled', 'targetLang'],
    validate: overrides.validate,
  });
  let currentSettingsVersion = 0;
  settingsStore.subscribe((snapshot) => {
    currentSettingsVersion = snapshot.version;
  });
  const vault = createSecretVault({
    kv,
    clock,
    context: createTrustedExtensionContext(),
  });
  const leaseManager = createLeaseManager({
    clock,
    generateId: createIds(),
    getSettingsVersion: () => currentSettingsVersion,
    leaseTtlMs: overrides.leaseTtlMs ?? 60_000,
  });
  const memoryPermissions = createMemoryPermissions({ onRequest: overrides.onRequest });
  const permissions = createHostPermissionRegistry({
    permissions: memoryPermissions.api,
    fixedHosts: ['https://api.openai.com'],
    clock,
  });
  const secretReadCalls = [];
  const wrappedVault = {
    ...vault,
    readSecret: async (providerId, context) => {
      secretReadCalls.push(providerId);
      return vault.readSecret(providerId, context);
    },
  };
  const probeCalls = [];
  const connectionTest = createConnectionTestService({
    vault: wrappedVault,
    permissions,
    clock,
    probe: async (request) => {
      probeCalls.push(request);
      if (overrides.probe) return overrides.probe(request);
      return undefined;
    },
  });
  const translationHooks = [];
  const service = createMessageService({
    settingsStore,
    secretVault: vault,
    leaseManager,
    connectionTest,
    permissions,
    policy,
    clock,
    onTranslationRequested: (work, signal) => {
      translationHooks.push({ work, signal });
    },
  });
  const siteCtx = resolveSenderContext(siteSender(), policy);
  let sequence = 0;
  async function send(type, payload, sender = extensionSender(), handleOptions = {}, envOptions = {}) {
    const id = envOptions.id ?? `req-${(sequence += 1)}`;
    const now = envOptions.now ?? clock.now();
    const envelope =
      envOptions.raw ??
      buildEnvelope(type, payload, { id, now, limits: envOptions.limits });
    return service.handle(envelope, sender, handleOptions);
  }
  return {
    kv,
    clock,
    policy,
    settingsStore,
    vault,
    leaseManager,
    memoryPermissions,
    permissions,
    secretReadCalls,
    probeCalls,
    translationHooks,
    service,
    siteCtx,
    send,
  };
}

test('settings are committed by extension pages while sites only see an allowlisted snapshot', async () => {
  const { send, siteCtx } = setup();
  const commit = await send(MESSAGE_TYPES.SETTINGS_COMMIT, {
    patch: {
      enabled: true,
      provider: 'deepseek',
      model: 'deepseek-chat',
      targetLang: 'zh-CN',
    },
  });
  assert.equal(commit.ok, true);
  assert.equal(commit.value.version, 1);

  const lease = await send(
    MESSAGE_TYPES.LEASE_OPEN,
    { contentId: 'video-a', contentVersion: 'v1' },
    siteSender(),
  );
  assert.equal(lease.ok, true);
  assert.equal(lease.value.lease.settingsVersion, 1);
  assert.deepEqual(lease.value.settings, {
    version: 1,
    updatedAt: 1_000,
    settings: { enabled: true, targetLang: 'zh-CN' },
  });
  assert.equal(JSON.stringify(lease).includes('provider'), false);
  assert.equal(JSON.stringify(lease).includes('deepseek-chat'), false);

  const readPublic = await send(
    MESSAGE_TYPES.SETTINGS_READ_PUBLIC,
    { leaseId: lease.value.lease.leaseId },
    siteSender(),
  );
  assert.equal(readPublic.ok, true);
  assert.deepEqual(readPublic.value, lease.value.settings);
  assert.equal(readPublic.value.settings.provider, undefined);
  assert.equal(siteCtx.role, 'site');
});

test('site role cannot change settings, touch secrets, test providers or grant permissions', async () => {
  const { send, settingsStore, probeCalls, memoryPermissions, leaseManager } = setup();
  const before = await settingsStore.getSnapshot();

  for (const [type, payload, handleOptions] of [
    [MESSAGE_TYPES.SETTINGS_COMMIT, { patch: { enabled: true } }, {}],
    [MESSAGE_TYPES.SETTINGS_GET, {}, {}],
    [MESSAGE_TYPES.SECRETS_STATUS, { providerId: 'openai' }, {}],
    [MESSAGE_TYPES.SECRETS_SET, { providerId: 'openai', value: FAKE_SECRET }, {}],
    [MESSAGE_TYPES.SECRETS_CLEAR, { providerId: 'openai' }, {}],
    [MESSAGE_TYPES.CONNECTION_TEST_RUN, { providerId: 'openai' }, {}],
    [MESSAGE_TYPES.PERMISSIONS_STATUS, {}, {}],
    [MESSAGE_TYPES.PERMISSIONS_REQUEST, { origin: 'https://api.example.com' }, { userGesture: true }],
    [MESSAGE_TYPES.PERMISSIONS_REVOKE, { origin: 'https://api.example.com' }, {}],
  ]) {
    const response = await send(type, payload, siteSender(), handleOptions);
    assert.equal(response.ok, false);
    assert.equal(response.error.code, 'FORBIDDEN_OPERATION');
  }

  assert.deepEqual(await settingsStore.getSnapshot(), before);
  assert.equal(probeCalls.length, 0);
  assert.equal(memoryPermissions.calls.request.length, 0);
  assert.equal(memoryPermissions.calls.remove.length, 0);
  assert.equal(leaseManager.stats().leases, 0);
});

test('extension pages cannot exercise site lease and translation operations', async () => {
  const { send } = setup();
  for (const [type, payload] of [
    [MESSAGE_TYPES.LEASE_OPEN, { contentId: 'video-a', contentVersion: 'v1' }],
    [MESSAGE_TYPES.LEASE_CLOSE, { leaseId: 'lease-1' }],
    [MESSAGE_TYPES.TRANSLATION_SUBMIT, {
      leaseId: 'lease-1',
      contentId: 'video-a',
      contentVersion: 'v1',
      text: 'hello',
    }],
    [MESSAGE_TYPES.TRANSLATION_CANCEL, { leaseId: 'lease-1', requestId: 'req-1' }],
    [MESSAGE_TYPES.SETTINGS_READ_PUBLIC, { leaseId: 'lease-1' }],
  ]) {
    const response = await send(type, payload, extensionSender('popup.html'));
    assert.equal(response.ok, false);
    assert.equal(response.error.code, 'FORBIDDEN_OPERATION');
  }
});

test('forged senders, wrong extension ids and disallowed frames are rejected', async () => {
  const { send, settingsStore } = setup();
  const badSenders = [
    { ...extensionSender(), id: 'wrong-extension' },
    { ...siteSender(), origin: 'https://evil.example', url: 'https://evil.example/watch' },
    {
      ...siteSender(),
      origin: 'https://www.youtube.com.evil.example',
      url: 'https://www.youtube.com.evil.example/watch',
    },
    { ...siteSender(), origin: 'http://www.youtube.com', url: 'http://www.youtube.com/watch' },
    { ...siteSender(), frameId: 1 },
    { ...siteSender(), documentId: '' },
    { ...siteSender(), tab: undefined },
    { ...extensionSender(), url: 'https://www.youtube.com/options.html', origin: 'https://www.youtube.com' },
  ];
  for (const sender of badSenders) {
    const response = await send(
      MESSAGE_TYPES.SETTINGS_COMMIT,
      { patch: { enabled: true } },
      sender,
    );
    assert.equal(response.ok, false);
    assert.equal(response.error.code, 'INVALID_SENDER');
  }
  assert.equal((await settingsStore.getSnapshot()).version, 0);
});

test('protocol rejects bad versions, stale timestamps, injected provider fields and oversized text', async () => {
  const { send, clock, leaseManager, translationHooks } = setup();
  const leaseResponse = await send(
    MESSAGE_TYPES.LEASE_OPEN,
    { contentId: 'video-a', contentVersion: 'v1' },
    siteSender(),
  );
  const leaseId = leaseResponse.value.lease.leaseId;
  const validPayload = {
    leaseId,
    contentId: 'video-a',
    contentVersion: 'v1',
    text: 'hello',
  };

  const badVersion = await send(
    MESSAGE_TYPES.SETTINGS_GET,
    {},
    extensionSender(),
    {},
    { raw: { v: 2, type: MESSAGE_TYPES.SETTINGS_GET, id: 'bad-1', sentAt: clock.now(), payload: {} } },
  );
  assert.equal(badVersion.ok, false);
  assert.equal(badVersion.error.code, 'UNSUPPORTED_VERSION');

  const missingVersion = await send(
    MESSAGE_TYPES.SETTINGS_GET,
    {},
    extensionSender(),
    {},
    { raw: { type: MESSAGE_TYPES.SETTINGS_GET, id: 'bad-2', sentAt: clock.now(), payload: {} } },
  );
  assert.equal(missingVersion.error.code, 'INVALID_PAYLOAD');

  clock.set(35_000);
  const stale = await send(
    MESSAGE_TYPES.SETTINGS_GET,
    {},
    extensionSender(),
    {},
    { raw: { v: 1, type: MESSAGE_TYPES.SETTINGS_GET, id: 'old-1', sentAt: 1, payload: {} } },
  );
  assert.equal(stale.error.code, 'MESSAGE_EXPIRED');
  clock.set(1_000);

  for (const injected of [
    { ...validPayload, apiKey: FAKE_SECRET },
    { ...validPayload, provider: 'openai' },
    { ...validPayload, baseUrl: 'https://api.example.com' },
  ]) {
    const response = await send(
      MESSAGE_TYPES.TRANSLATION_SUBMIT,
      injected,
      siteSender(),
      {},
      {
        raw: {
          v: 1,
          type: MESSAGE_TYPES.TRANSLATION_SUBMIT,
          id: 'injected-1',
          sentAt: clock.now(),
          payload: injected,
        },
      },
    );
    assert.equal(response.ok, false);
    assert.equal(response.error.code, 'FORBIDDEN_FIELD');
    assert.equal(JSON.stringify(response).includes(FAKE_SECRET), false);
  }
  const oversized = await send(
    MESSAGE_TYPES.TRANSLATION_SUBMIT,
    {},
    siteSender(),
    {},
    {
      raw: {
        v: 1,
        type: MESSAGE_TYPES.TRANSLATION_SUBMIT,
        id: 'oversized-1',
        sentAt: clock.now(),
        payload: { ...validPayload, text: 'x'.repeat(9_000) },
      },
    },
  );
  assert.equal(oversized.ok, false);
  assert.equal(oversized.error.code, 'OVERSIZED_TEXT');
  assert.equal(translationHooks.length, 0);
  assert.equal(leaseManager.stats().activeRequests, 0);
});

test('translation submissions enforce lease identity, reject duplicates and expose no provider fields', async () => {
  const { send, leaseManager, translationHooks, siteCtx } = setup();
  const lease = await send(
    MESSAGE_TYPES.LEASE_OPEN,
    { contentId: 'video-a', contentVersion: 'v1' },
    siteSender(),
  );
  const leaseId = lease.value.lease.leaseId;

  const accepted = await send(
    MESSAGE_TYPES.TRANSLATION_SUBMIT,
    { leaseId, contentId: 'video-a', contentVersion: 'v1', text: 'hello world' },
    siteSender(),
    {},
    { id: 'dup-1' },
  );
  assert.equal(accepted.ok, true);
  assert.equal(accepted.value.accepted, true);
  assert.equal(translationHooks.length, 1);
  const work = translationHooks[0].work;
  assert.deepEqual(Object.keys(work).sort(), [
    'contentId',
    'contentVersion',
    'generation',
    'leaseId',
    'requestId',
    'settingsVersion',
    'text',
  ]);
  assert.equal('provider' in work, false);
  assert.equal('baseUrl' in work, false);
  assert.equal('apiKey' in work, false);

  const duplicate = await send(
    MESSAGE_TYPES.TRANSLATION_SUBMIT,
    { leaseId, contentId: 'video-a', contentVersion: 'v1', text: 'other' },
    siteSender(),
    {},
    { id: 'dup-1' },
  );
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.error.code, 'DUPLICATE_REQUEST');
  assert.equal(translationHooks.length, 1);

  const crossVideo = await send(
    MESSAGE_TYPES.TRANSLATION_SUBMIT,
    { leaseId, contentId: 'video-b', contentVersion: 'v1', text: 'cross video' },
    siteSender(),
  );
  assert.equal(crossVideo.ok, false);
  assert.equal(crossVideo.error.code, 'LEASE_STALE');
  assert.equal(translationHooks.length, 1);

  const commitSpy = [];
  const completion = leaseManager.completeRequest(
    siteCtx,
    { leaseId, requestId: 'dup-1' },
    (receipt) => {
      commitSpy.push(receipt);
      return 'ok';
    },
  );
  assert.equal(completion.value, 'ok');
  assert.equal(commitSpy.length, 1);
  assert.equal(commitSpy[0].requestId, 'dup-1');
  assert.throws(
    () =>
      leaseManager.completeRequest(
        siteCtx,
        { leaseId, requestId: 'dup-1' },
        () => 'duplicate',
      ),
    (error) => error.code === 'DUPLICATE_REQUEST',
  );
});

test('site cancellation aborts work and blocks completion through the lease boundary', async () => {
  const { send, leaseManager, translationHooks, siteCtx } = setup();
  const lease = await send(
    MESSAGE_TYPES.LEASE_OPEN,
    { contentId: 'video-a', contentVersion: 'v1' },
    siteSender(),
  );
  const leaseId = lease.value.lease.leaseId;
  await send(
    MESSAGE_TYPES.TRANSLATION_SUBMIT,
    { leaseId, contentId: 'video-a', contentVersion: 'v1', text: 'cancel me' },
    siteSender(),
    {},
    { id: 'cancel-1' },
  );
  const signal = translationHooks[0].signal;

  const canceled = await send(
    MESSAGE_TYPES.TRANSLATION_CANCEL,
    { leaseId, requestId: 'cancel-1' },
    siteSender(),
    {},
    { id: 'cancel-msg-1' },
  );
  assert.deepEqual(canceled, { ok: true, id: 'cancel-msg-1', value: { canceled: true } });
  assert.equal(signal.aborted, true);
  assert.equal(signal.reason, 'CANCELLED');

  let committed = false;
  assert.throws(
    () =>
      leaseManager.completeRequest(
        siteCtx,
        { leaseId, requestId: 'cancel-1' },
        () => {
          committed = true;
        },
      ),
    (error) => error.code === 'REQUEST_ABORTED',
  );
  assert.equal(committed, false);

  const otherPage = await send(
    MESSAGE_TYPES.TRANSLATION_CANCEL,
    { leaseId, requestId: 'cancel-1' },
    siteSender({ documentId: 'doc-2' }),
  );
  assert.equal(otherPage.ok, false);
  assert.equal(otherPage.error.code, 'LEASE_SENDER_MISMATCH');
});

test('settings changes abort old work, reject late commits and advance the public version', async () => {
  const { send, leaseManager, translationHooks, siteCtx } = setup();
  await send(MESSAGE_TYPES.SETTINGS_COMMIT, {
    patch: { enabled: true, targetLang: 'zh-CN' },
  });
  const lease = await send(
    MESSAGE_TYPES.LEASE_OPEN,
    { contentId: 'video-a', contentVersion: 'v1' },
    siteSender(),
  );
  const leaseId = lease.value.lease.leaseId;
  await send(
    MESSAGE_TYPES.TRANSLATION_SUBMIT,
    { leaseId, contentId: 'video-a', contentVersion: 'v1', text: 'slow subtitle' },
    siteSender(),
    {},
    { id: 'slow-1' },
  );
  const signal = translationHooks[0].signal;

  const commit = await send(MESSAGE_TYPES.SETTINGS_COMMIT, {
    patch: { targetLang: 'en' },
    baseVersion: 1,
  });
  assert.equal(commit.ok, true);
  assert.equal(commit.value.version, 2);
  assert.equal(signal.aborted, true);
  assert.equal(signal.reason, 'SETTINGS_CHANGED');

  let committed = false;
  assert.throws(
    () =>
      leaseManager.completeRequest(
        siteCtx,
        { leaseId, requestId: 'slow-1' },
        () => {
          committed = true;
        },
      ),
    (error) => error.code === 'LEASE_STALE',
  );
  assert.equal(committed, false);

  const staleSubmit = await send(
    MESSAGE_TYPES.TRANSLATION_SUBMIT,
    { leaseId, contentId: 'video-a', contentVersion: 'v1', text: 'stale' },
    siteSender(),
  );
  assert.equal(staleSubmit.error.code, 'LEASE_STALE');

  const stalePublic = await send(
    MESSAGE_TYPES.SETTINGS_READ_PUBLIC,
    { leaseId },
    siteSender(),
  );
  assert.equal(stalePublic.error.code, 'LEASE_STALE');

  const conflict = await send(MESSAGE_TYPES.SETTINGS_COMMIT, {
    patch: { enabled: false },
    baseVersion: 1,
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error.code, 'SETTINGS_CONFLICT');

  const fresh = await send(
    MESSAGE_TYPES.LEASE_OPEN,
    { contentId: 'video-a', contentVersion: 'v1' },
    siteSender(),
  );
  assert.equal(fresh.value.lease.settingsVersion, 2);
  assert.equal(fresh.value.settings.settings.targetLang, 'en');
});

test('credential values never appear in settings, status, connection tests or error responses', async () => {
  const { send, probeCalls, settingsStore, kv } = setup({
    probe: async () => {
      const error = new Error(`upstream rejected ${FAKE_SECRET} with Bearer abcdef123456`);
      error.code = 'AUTH';
      throw error;
    },
  });
  const setResponse = await send(MESSAGE_TYPES.SECRETS_SET, {
    providerId: 'openai',
    value: FAKE_SECRET,
  });
  assert.equal(setResponse.ok, true);
  assert.deepEqual(setResponse.value, {
    providerId: 'openai',
    configured: true,
    updatedAt: 1_000,
  });
  assert.equal(JSON.stringify(setResponse).includes(FAKE_SECRET), false);

  const status = await send(MESSAGE_TYPES.SECRETS_STATUS, { providerId: 'openai' });
  assert.equal(status.value.configured, true);
  assert.equal(JSON.stringify(status).includes(FAKE_SECRET), false);

  await send(MESSAGE_TYPES.SETTINGS_COMMIT, {
    patch: { enabled: true, provider: 'openai', model: 'gpt-4o-mini' },
  });
  const settings = await send(MESSAGE_TYPES.SETTINGS_GET, {});
  assert.equal(JSON.stringify(settings).includes(FAKE_SECRET), false);

  const lease = await send(
    MESSAGE_TYPES.LEASE_OPEN,
    { contentId: 'video-a', contentVersion: 'v1' },
    siteSender(),
  );
  assert.equal(JSON.stringify(lease).includes(FAKE_SECRET), false);

  const testResponse = await send(MESSAGE_TYPES.CONNECTION_TEST_RUN, {
    providerId: 'openai',
    model: 'draft-model',
  });
  assert.equal(testResponse.ok, true);
  assert.equal(testResponse.value.ok, false);
  assert.equal(testResponse.value.error.code, 'AUTH');
  assert.equal(JSON.stringify(testResponse).includes(FAKE_SECRET), false);
  assert.equal(JSON.stringify(testResponse).includes('abcdef123456'), false);
  assert.equal(JSON.stringify(testResponse).includes('[REDACTED]'), true);
  assert.equal(probeCalls.length, 1);
  assert.equal(probeCalls[0].secret, FAKE_SECRET);

  const snapshot = await settingsStore.getSnapshot();
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.settings.provider, 'openai');
  assert.equal(JSON.stringify(snapshot).includes(FAKE_SECRET), false);

  const dump = kv.dump();
  const publicRecord = Object.entries(dump).find(([key]) => key.includes('settings'));
  assert.ok(publicRecord);
  assert.equal(publicRecord[1].includes(FAKE_SECRET), false);
  assert.equal(Object.keys(dump).some((key) => key.includes('cache')), false);
});

test('unexpected validator failures return generic errors without leaking internal text', async () => {
  const { send } = setup({
    validate() {
      const error = new Error(`internal failure with ${FAKE_SECRET}`);
      throw error;
    },
  });
  const response = await send(MESSAGE_TYPES.SETTINGS_COMMIT, {
    patch: { enabled: true },
  });
  assert.equal(response.ok, false);
  assert.equal(response.error.code, 'INTERNAL_ERROR');
  assert.equal(response.error.message, 'Request failed.');
  assert.equal(JSON.stringify(response).includes(FAKE_SECRET), false);
  assert.equal(JSON.stringify(response).includes('internal failure'), false);
  assert.equal('stack' in response.error, false);
});

test('connection test drafts do not alter preferred settings or cache state', async () => {
  const { send, settingsStore, kv, probeCalls } = setup();
  await send(MESSAGE_TYPES.SETTINGS_COMMIT, {
    patch: { enabled: true, provider: 'openai', model: 'gpt-4o-mini' },
  });
  await send(MESSAGE_TYPES.SECRETS_SET, { providerId: 'openai', value: FAKE_SECRET });
  const beforeSettings = await settingsStore.getSnapshot();
  const beforeDump = structuredClone(kv.dump());

  const result = await send(MESSAGE_TYPES.CONNECTION_TEST_RUN, {
    providerId: 'openai',
    model: 'gpt-draft',
  });
  assert.equal(result.ok, true);
  assert.equal(result.value.ok, true);
  assert.equal(result.value.model, 'gpt-draft');
  assert.equal(probeCalls[0].secret, FAKE_SECRET);
  assert.deepEqual(await settingsStore.getSnapshot(), beforeSettings);
  assert.deepEqual(kv.dump(), beforeDump);
});

test('host permission requests require a gesture, are deduplicated, show denial and can be revoked', async () => {
  const granted = setup();
  assert.equal(granted.memoryPermissions.calls.contains.length, 0);
  assert.equal(granted.memoryPermissions.calls.request.length, 0);
  assert.equal(granted.memoryPermissions.calls.remove.length, 0);
  const fixed = await granted.send(MESSAGE_TYPES.PERMISSIONS_REQUEST, {
    origin: 'https://api.openai.com',
  }, extensionSender(), { userGesture: true });
  assert.equal(fixed.value.fixed, true);
  assert.equal(fixed.value.granted, true);
  assert.equal(granted.memoryPermissions.calls.request.length, 0);

  const noGesture = await granted.send(MESSAGE_TYPES.PERMISSIONS_REQUEST, {
    origin: 'https://api.example.com',
  });
  assert.equal(noGesture.ok, false);
  assert.equal(noGesture.error.code, 'PERMISSION_GESTURE_REQUIRED');
  assert.equal(granted.memoryPermissions.calls.request.length, 0);

  const first = await granted.send(MESSAGE_TYPES.PERMISSIONS_REQUEST, {
    origin: 'https://api.example.com/v1',
  }, extensionSender(), { userGesture: true });
  assert.equal(first.ok, true);
  assert.equal(first.value.granted, true);
  assert.equal(first.value.alreadyGranted, false);
  assert.equal(first.value.origin, 'https://api.example.com');
  assert.equal(first.value.pattern, 'https://api.example.com/*');
  assert.equal(granted.memoryPermissions.calls.request.length, 1);

  const duplicate = await granted.send(MESSAGE_TYPES.PERMISSIONS_REQUEST, {
    origin: 'https://api.example.com',
  }, extensionSender(), { userGesture: true });
  assert.equal(duplicate.value.alreadyGranted, true);
  assert.equal(granted.memoryPermissions.calls.request.length, 1);

  const concurrentOrigin = 'https://api.concurrent.example';
  const [firstConcurrent, secondConcurrent] = await Promise.all([
    granted.send(
      MESSAGE_TYPES.PERMISSIONS_REQUEST,
      { origin: concurrentOrigin },
      extensionSender(),
      { userGesture: true },
    ),
    granted.send(
      MESSAGE_TYPES.PERMISSIONS_REQUEST,
      { origin: concurrentOrigin },
      extensionSender(),
      { userGesture: true },
    ),
  ]);
  assert.equal(firstConcurrent.value.granted, true);
  assert.equal(secondConcurrent.value.granted, true);
  assert.equal(
    granted.memoryPermissions.calls.request.filter((call) =>
      call.includes('https://api.concurrent.example/*'),
    ).length,
    1,
  );

  const status = await granted.send(MESSAGE_TYPES.PERMISSIONS_STATUS, {
    origin: 'https://api.example.com',
  });
  assert.equal(status.value.granted, true);
  assert.equal(status.value.decision, 'granted');

  const revoked = await granted.send(MESSAGE_TYPES.PERMISSIONS_REVOKE, {
    origin: 'https://api.example.com',
  });
  assert.equal(revoked.value.revoked, true);
  assert.equal(revoked.value.granted, false);
  assert.equal(granted.memoryPermissions.calls.remove.length, 1);
  assert.equal(await granted.permissions.isAuthorized('https://api.example.com'), false);

  const afterRevoke = await granted.send(MESSAGE_TYPES.PERMISSIONS_STATUS, {
    origin: 'https://api.example.com',
  });
  assert.equal(afterRevoke.value.decision, 'revoked');

  const fixedRevoke = await granted.send(MESSAGE_TYPES.PERMISSIONS_REVOKE, {
    origin: 'https://api.openai.com',
  });
  assert.equal(fixedRevoke.ok, false);
  assert.equal(fixedRevoke.error.code, 'FIXED_HOST_NOT_REVOCABLE');

  const denied = setup({ onRequest: async () => false });
  const deniedResponse = await denied.send(MESSAGE_TYPES.PERMISSIONS_REQUEST, {
    origin: 'https://api.example.com',
  }, extensionSender(), { userGesture: true });
  assert.equal(deniedResponse.ok, true);
  assert.equal(deniedResponse.value.granted, false);
  assert.equal(deniedResponse.value.denied, true);
  assert.equal(deniedResponse.value.reason, 'user_denied');
  const deniedStatus = await denied.send(MESSAGE_TYPES.PERMISSIONS_STATUS, {
    origin: 'https://api.example.com',
  });
  assert.equal(deniedStatus.value.decision, 'denied');
  assert.equal(deniedStatus.value.reason, 'user_denied');
});

test('host permissions reject wildcards, insecure origins, credentials and non-default ports', async () => {
  const { send, memoryPermissions } = setup();
  const credentialOrigin = ['https://user:', 'fake-pass', '@api.example.com'].join('');
  for (const origin of [
    'https://*/*',
    'http://api.example.com',
    credentialOrigin,
    'https://api.example.com:8443',
    'https://api.example.com/v1?key=bad',
    'not a url',
  ]) {
    const response = await send(
      MESSAGE_TYPES.PERMISSIONS_REQUEST,
      { origin },
      extensionSender(),
      { userGesture: true },
    );
    assert.equal(response.ok, false);
    assert.equal(response.error.code, 'INVALID_ORIGIN');
  }
  assert.equal(memoryPermissions.calls.request.length, 0);
});

test('expired leases reject both stale envelopes and freshly timestamped late work', async () => {
  const { send, clock, translationHooks } = setup({ leaseTtlMs: 60_000 });
  const lease = await send(
    MESSAGE_TYPES.LEASE_OPEN,
    { contentId: 'video-a', contentVersion: 'v1' },
    siteSender(),
  );
  const leaseId = lease.value.lease.leaseId;
  const firstSubmit = await send(
    MESSAGE_TYPES.TRANSLATION_SUBMIT,
    { leaseId, contentId: 'video-a', contentVersion: 'v1', text: 'first' },
    siteSender(),
  );
  assert.equal(firstSubmit.ok, true);

  clock.set(61_001);
  const oldEnvelope = await send(
    MESSAGE_TYPES.TRANSLATION_SUBMIT,
    { leaseId, contentId: 'video-a', contentVersion: 'v1', text: 'late old' },
    siteSender(),
    {},
    { id: 'late-old', now: 1_000 },
  );
  assert.equal(oldEnvelope.error.code, 'MESSAGE_EXPIRED');

  const lateWork = await send(
    MESSAGE_TYPES.TRANSLATION_SUBMIT,
    { leaseId, contentId: 'video-a', contentVersion: 'v1', text: 'late fresh envelope' },
    siteSender(),
    {},
    { id: 'late-fresh', now: 61_001 },
  );
  assert.equal(lateWork.ok, false);
  assert.equal(lateWork.error.code, 'LEASE_EXPIRED');
  assert.equal(translationHooks[0].signal.aborted, true);
  assert.equal(translationHooks[0].signal.reason, 'LEASE_EXPIRED');
});

test('a rejected translation scheduler fails the request without leaking internal errors', async () => {
  const { send, leaseManager, siteCtx } = setup();
  const lease = await send(
    MESSAGE_TYPES.LEASE_OPEN,
    { contentId: 'video-a', contentVersion: 'v1' },
    siteSender(),
  );
  const leaseId = lease.value.lease.leaseId;
  let capturedSignal = null;
  const response = await send(
    MESSAGE_TYPES.TRANSLATION_SUBMIT,
    { leaseId, contentId: 'video-a', contentVersion: 'v1', text: 'schedule failure' },
    siteSender(),
    {
      onTranslationRequested: async (_work, signal) => {
        capturedSignal = signal;
        throw new Error(`scheduler failed with ${FAKE_SECRET}`);
      },
    },
    { id: 'hook-fail-1' },
  );
  assert.deepEqual(response, {
    ok: false,
    id: 'hook-fail-1',
    error: {
      code: 'TRANSLATION_UNAVAILABLE',
      message: 'Translation work could not be scheduled.',
    },
  });
  assert.equal(JSON.stringify(response).includes(FAKE_SECRET), false);
  assert.ok(capturedSignal);
  assert.equal(leaseManager.stats().activeRequests, 0);

  assert.throws(
    () =>
      leaseManager.completeRequest(
        siteCtx,
        { leaseId, requestId: 'hook-fail-1' },
        () => 'must-not-commit',
      ),
    (error) => error.code === 'REQUEST_STALE',
  );
});

test('optional trusted services report UNAVAILABLE rather than partially executing', async () => {
  const base = setup();
  const service = createMessageService({
    settingsStore: base.settingsStore,
    secretVault: base.vault,
    leaseManager: base.leaseManager,
    policy: base.policy,
    clock: base.clock,
  });

  for (const [index, [type, payload]] of [
    [MESSAGE_TYPES.CONNECTION_TEST_RUN, { providerId: 'openai' }],
    [MESSAGE_TYPES.PERMISSIONS_STATUS, {}],
    [MESSAGE_TYPES.PERMISSIONS_REQUEST, { origin: 'https://api.example.com' }],
    [MESSAGE_TYPES.PERMISSIONS_REVOKE, { origin: 'https://api.example.com' }],
  ].entries()) {
    const envelope = buildEnvelope(type, payload, {
      id: `unavailable-${index + 1}`,
      now: base.clock.now(),
    });
    const response = await service.handle(envelope, extensionSender());
    assert.equal(response.ok, false);
    assert.equal(response.error.code, 'UNAVAILABLE');
  }
  assert.equal(base.memoryPermissions.calls.contains.length, 0);
  assert.equal(base.memoryPermissions.calls.request.length, 0);
  assert.equal(base.memoryPermissions.calls.remove.length, 0);
  assert.equal(base.probeCalls.length, 0);
});

test('connection test enforces host permissions before reading secrets or probing custom baseUrl', async () => {
  const { send, secretReadCalls, probeCalls, memoryPermissions, settingsStore, vault, leaseManager, policy, clock } = setup();
  const customBaseUrl = 'https://custom.provider.example/v1';
  const customOrigin = 'https://custom.provider.example';

  await send(MESSAGE_TYPES.SECRETS_SET, { providerId: 'openai', value: FAKE_SECRET });

  // Unapproved custom host: rejected with PERMISSION_DENIED, zero secret reads, zero probe calls
  const unapproved = await send(MESSAGE_TYPES.CONNECTION_TEST_RUN, {
    providerId: 'openai',
    baseUrl: customBaseUrl,
  });
  assert.equal(unapproved.ok, false);
  assert.equal(unapproved.error.code, 'PERMISSION_DENIED');
  assert.equal(secretReadCalls.length, 0);
  assert.equal(probeCalls.length, 0);

  // Grant custom host: succeeds with 1 secret read and 1 probe call
  const grant = await send(
    MESSAGE_TYPES.PERMISSIONS_REQUEST,
    { origin: customOrigin },
    extensionSender(),
    { userGesture: true },
  );
  assert.equal(grant.ok, true);
  assert.equal(grant.value.granted, true);

  const allowed = await send(MESSAGE_TYPES.CONNECTION_TEST_RUN, {
    providerId: 'openai',
    baseUrl: customBaseUrl,
    model: 'custom-model',
  });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.value.ok, true);
  assert.equal(secretReadCalls.length, 1);
  assert.equal(probeCalls.length, 1);
  assert.equal(probeCalls[0].baseUrl, customBaseUrl);
  assert.equal(probeCalls[0].secret, FAKE_SECRET);

  // Revoke custom host: subsequent test fails with PERMISSION_DENIED, zero new reads/probes
  const revoke = await send(MESSAGE_TYPES.PERMISSIONS_REVOKE, { origin: customOrigin });
  assert.equal(revoke.ok, true);
  assert.equal(revoke.value.revoked, true);

  const revoked = await send(MESSAGE_TYPES.CONNECTION_TEST_RUN, {
    providerId: 'openai',
    baseUrl: customBaseUrl,
  });
  assert.equal(revoked.ok, false);
  assert.equal(revoked.error.code, 'PERMISSION_DENIED');
  assert.equal(secretReadCalls.length, 1);
  assert.equal(probeCalls.length, 1);

  // External browser revocation also blocks immediately
  memoryPermissions.grant(`${customOrigin}/*`);
  memoryPermissions.revoke(`${customOrigin}/*`);
  const externallyRevoked = await send(MESSAGE_TYPES.CONNECTION_TEST_RUN, {
    providerId: 'openai',
    baseUrl: customBaseUrl,
  });
  assert.equal(externallyRevoked.ok, false);
  assert.equal(externallyRevoked.error.code, 'PERMISSION_DENIED');
  assert.equal(secretReadCalls.length, 1);
  assert.equal(probeCalls.length, 1);

  // Missing permissions registry on message service returns UNAVAILABLE with zero reads/probes
  const noPermReads = [];
  const noPermProbes = [];
  const noPermConnectionTest = createConnectionTestService({
    vault: {
      ...vault,
      readSecret: async (providerId, context) => {
        noPermReads.push(providerId);
        return vault.readSecret(providerId, context);
      },
    },
    clock,
    probe: async (request) => {
      noPermProbes.push(request);
    },
  });
  const noPermService = createMessageService({
    settingsStore,
    secretVault: vault,
    leaseManager,
    connectionTest: noPermConnectionTest,
    policy,
    clock,
  });
  const noPermResponse = await noPermService.handle(
    buildEnvelope(
      MESSAGE_TYPES.CONNECTION_TEST_RUN,
      { providerId: 'openai', baseUrl: customBaseUrl },
      { id: 'no-perm-1', now: clock.now() },
    ),
    extensionSender(),
  );
  assert.equal(noPermResponse.ok, false);
  assert.equal(noPermResponse.error.code, 'UNAVAILABLE');
  assert.equal(noPermReads.length, 0);
  assert.equal(noPermProbes.length, 0);
});
