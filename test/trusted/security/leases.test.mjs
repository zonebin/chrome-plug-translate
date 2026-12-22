import test from 'node:test';
import assert from 'node:assert/strict';
import { createLeaseManager } from '../../../src/trusted/security/leases.mjs';
import { createMemoryKv } from '../../../src/trusted/security/memory-kv.mjs';
import { TrustError } from '../../../src/trusted/security/errors.mjs';
import {
  createClock,
  createIds,
  siteContext,
} from './helpers.mjs';

function setup(overrides = {}) {
  const clock = overrides.clock ?? createClock(1_000);
  const state = overrides.state ?? { settingsVersion: 3 };
  const manager = createLeaseManager({
    clock,
    generateId: createIds(),
    getSettingsVersion: () => state.settingsVersion,
    leaseTtlMs: overrides.leaseTtlMs ?? 5_000,
    maxLeases: overrides.maxLeases ?? 8,
    maxRequestsPerLease: overrides.maxRequestsPerLease ?? 8,
    maxActiveRequestsPerLease: overrides.maxActiveRequestsPerLease ?? 4,
  });
  const context = siteContext({
    tabId: overrides.tabId ?? 7,
    documentId: overrides.documentId ?? 'doc-1',
    origin: overrides.origin ?? 'https://www.youtube.com',
  });
  return { clock, state, manager, context };
}

function openLease(manager, context, contentId = 'video-a', contentVersion = 'v1') {
  return manager.openLease(context, { contentId, contentVersion });
}

function openRequest(manager, context, lease, requestId = 'req-1') {
  return manager.openRequest(context, {
    leaseId: lease.leaseId,
    contentId: lease.contentId,
    contentVersion: lease.contentVersion,
    requestId,
  });
}

test('requests can be completed once and commit receives a fresh content receipt', () => {
  const { manager, context } = setup();
  const lease = openLease(manager, context);
  assert.equal(lease.settingsVersion, 3);
  assert.equal(manager.getLease(context, lease.leaseId).leaseId, lease.leaseId);

  const request = openRequest(manager, context, lease);
  assert.equal(request.signal.aborted, false);
  assert.equal(request.contentId, 'video-a');
  assert.equal(request.contentVersion, 'v1');

  const commits = [];
  const result = manager.completeRequest(
    context,
    { leaseId: lease.leaseId, requestId: request.requestId },
    (receipt) => {
      commits.push(receipt);
      return 'translated';
    },
  );
  assert.equal(result.value, 'translated');
  assert.deepEqual(result.receipt, {
    leaseId: lease.leaseId,
    requestId: request.requestId,
    contentId: 'video-a',
    contentVersion: 'v1',
    settingsVersion: 3,
    generation: request.generation,
  });
  assert.equal(commits.length, 1);
  assert.equal(Object.isFrozen(commits[0]), true);

  assert.throws(
    () =>
      manager.completeRequest(
        context,
        { leaseId: lease.leaseId, requestId: request.requestId },
        () => 'again',
      ),
    (error) => error.code === 'DUPLICATE_REQUEST',
  );
  assert.throws(
    () => openRequest(manager, context, lease),
    (error) => error.code === 'DUPLICATE_REQUEST',
  );
  assert.equal(commits.length, 1);
  assert.deepEqual(manager.stats(), { leases: 1, activeRequests: 0, totalRequests: 1 });
});

test('a new lease supersedes earlier leases for the same document and aborts old work', () => {
  const { manager, context } = setup();
  const first = openLease(manager, context);
  const request = openRequest(manager, context, first);
  const second = openLease(manager, context, 'video-b', 'v2');

  assert.equal(request.signal.aborted, true);
  assert.equal(request.signal.reason, 'SUPERSEDED');
  assert.throws(() => manager.getLease(context, first.leaseId), (error) => error.code === 'LEASE_NOT_FOUND');
  assert.throws(
    () => openRequest(manager, context, first, 'req-2'),
    (error) => error.code === 'LEASE_NOT_FOUND',
  );
  assert.equal(manager.stats().leases, 1);

  const next = openRequest(manager, context, second, 'req-3');
  assert.equal(next.signal.aborted, false);
});

test('leases are bound to tab, document, frame and origin; submissions are bound to content', () => {
  const { manager, context } = setup();
  const lease = openLease(manager, context);
  const request = openRequest(manager, context, lease);

  for (const wrongContext of [
    siteContext({ tabId: 8, documentId: 'doc-1', origin: 'https://www.youtube.com' }),
    siteContext({ tabId: 7, documentId: 'doc-2', origin: 'https://www.youtube.com' }),
    siteContext({ tabId: 7, documentId: 'doc-1', origin: 'https://x.com' }),
    siteContext({ tabId: 7, documentId: 'doc-1', origin: 'https://www.youtube.com', frameId: 2 }),
  ]) {
    assert.throws(
      () => manager.getLease(wrongContext, lease.leaseId),
      (error) => error.code === 'LEASE_SENDER_MISMATCH',
    );
    assert.throws(
      () =>
        manager.completeRequest(
          wrongContext,
          { leaseId: lease.leaseId, requestId: request.requestId },
          () => 'wrong-page',
        ),
      (error) => error.code === 'LEASE_SENDER_MISMATCH',
    );
  }

  for (const identity of [
    { contentId: 'video-b', contentVersion: 'v1' },
    { contentId: 'video-a', contentVersion: 'v2' },
  ]) {
    assert.throws(
      () =>
        manager.openRequest({ ...context }, {
          leaseId: lease.leaseId,
          contentId: identity.contentId,
          contentVersion: identity.contentVersion,
          requestId: 'req-cross',
        }),
      (error) => error.code === 'LEASE_STALE',
    );
  }
  assert.equal(manager.stats().activeRequests, 1);
  assert.equal(openRequest(manager, context, lease, 'req-2').signal.aborted, false);
});

test('settings changes abort active work and make stale leases unusable', () => {
  const { manager, context, state } = setup();
  const lease = openLease(manager, context);
  const first = openRequest(manager, context, lease);

  state.settingsVersion = 4;
  assert.equal(manager.handleSettingsCommitted(4), 1);
  assert.equal(first.signal.aborted, true);
  assert.equal(first.signal.reason, 'SETTINGS_CHANGED');

  let commitCalled = false;
  assert.throws(
    () =>
      manager.completeRequest(
        context,
        { leaseId: lease.leaseId, requestId: first.requestId },
        () => {
          commitCalled = true;
        },
      ),
    (error) => error.code === 'LEASE_STALE',
  );
  assert.equal(commitCalled, false);
  assert.throws(
    () => openRequest(manager, context, lease, 'req-stale'),
    (error) => error.code === 'LEASE_STALE',
  );

  state.settingsVersion = 5;
  const freshLease = openLease(manager, context);
  assert.equal(freshLease.settingsVersion, 5);
  const second = openRequest(manager, context, freshLease, 'req-fresh');
  state.settingsVersion = 6;
  assert.throws(
    () =>
      manager.completeRequest(
        context,
        { leaseId: freshLease.leaseId, requestId: second.requestId },
        () => 'should-not-run',
      ),
    (error) => error.code === 'LEASE_STALE',
  );
  assert.equal(second.signal.aborted, true);
  assert.equal(second.signal.reason, 'SETTINGS_CHANGED');
});

test('cancellation aborts the signal and blocks late completion and id reuse', () => {
  const { manager, context } = setup();
  const lease = openLease(manager, context);
  const request = openRequest(manager, context, lease);

  assert.deepEqual(
    manager.cancelRequest(context, { leaseId: lease.leaseId, requestId: request.requestId }),
    { canceled: true },
  );
  assert.equal(request.signal.aborted, true);
  assert.equal(request.signal.reason, 'CANCELLED');
  assert.deepEqual(
    manager.cancelRequest(context, { leaseId: lease.leaseId, requestId: request.requestId }),
    { canceled: false },
  );

  let commitCalled = false;
  assert.throws(
    () =>
      manager.completeRequest(
        context,
        { leaseId: lease.leaseId, requestId: request.requestId },
        () => {
          commitCalled = true;
        },
      ),
    (error) => error.code === 'REQUEST_ABORTED',
  );
  assert.equal(commitCalled, false);
  assert.throws(
    () => openRequest(manager, context, lease),
    (error) => error.code === 'DUPLICATE_REQUEST',
  );
  assert.throws(
    () => manager.cancelRequest(context, { leaseId: lease.leaseId, requestId: 'missing' }),
    (error) => error.code === 'REQUEST_NOT_FOUND',
  );
});

test('request identifiers are scoped to their lease and cannot be reused across leases', () => {
  const { manager, context } = setup();
  const leaseA = openLease(manager, context, 'video-a', 'v1');
  const requestA = openRequest(manager, context, leaseA, 'req-shared');

  const otherContext = siteContext({
    tabId: 9,
    documentId: 'doc-9',
    origin: 'https://x.com',
  });
  const leaseB = openLease(manager, otherContext, 'article-1', 'v1');
  openRequest(manager, otherContext, leaseB, 'req-other');

  assert.throws(
    () =>
      manager.completeRequest(
        otherContext,
        { leaseId: leaseB.leaseId, requestId: 'req-shared' },
        () => 'wrong-lease',
      ),
    (error) => error.code === 'REQUEST_NOT_FOUND',
  );
  assert.throws(
    () =>
      manager.cancelRequest(otherContext, {
        leaseId: leaseB.leaseId,
        requestId: 'req-shared',
      }),
    (error) => error.code === 'REQUEST_NOT_FOUND',
  );
  assert.equal(requestA.signal.aborted, false);

  const completed = manager.completeRequest(
    context,
    { leaseId: leaseA.leaseId, requestId: requestA.requestId },
    (receipt) => receipt.generation,
  );
  assert.equal(completed.value, requestA.generation);
});

test('expired leases are swept without timers and late callbacks cannot commit', () => {
  const { manager, context, clock } = setup();
  const lease = openLease(manager, context);
  const request = openRequest(manager, context, lease);

  clock.set(5_999);
  assert.equal(manager.getLease(context, lease.leaseId).leaseId, lease.leaseId);

  clock.set(6_000);
  assert.throws(() => manager.getLease(context, lease.leaseId), (error) => error.code === 'LEASE_EXPIRED');
  assert.equal(request.signal.aborted, true);
  assert.equal(request.signal.reason, 'LEASE_EXPIRED');
  let commitCalled = false;
  assert.throws(
    () =>
      manager.completeRequest(
        context,
        { leaseId: lease.leaseId, requestId: request.requestId },
        () => {
          commitCalled = true;
        },
      ),
    (error) => error.code === 'LEASE_NOT_FOUND',
  );
  assert.equal(commitCalled, false);
  assert.deepEqual(manager.stats(), { leases: 0, activeRequests: 0, totalRequests: 0 });

  const next = openLease(manager, context, 'video-b', 'v2');
  assert.equal(next.expiresAt, 11_000);
});

test('page hide, content change, navigation, tab close and disable all release resources', () => {
  const { manager, context } = setup();

  const first = openLease(manager, context);
  const hiddenRequest = openRequest(manager, context, first, 'req-hidden');
  assert.equal(manager.handlePageHidden(context), 1);
  assert.equal(hiddenRequest.signal.aborted, true);
  assert.equal(hiddenRequest.signal.reason, 'PAGE_HIDDEN');
  assert.deepEqual(manager.stats().leases, 0);

  const second = openLease(manager, context, 'video-b', 'v2');
  const changedRequest = openRequest(manager, context, second, 'req-changed');
  assert.equal(manager.handleContentChanged(context), 1);
  assert.equal(changedRequest.signal.aborted, true);
  assert.equal(changedRequest.signal.reason, 'CONTENT_CHANGED');

  const oldDocument = siteContext({ tabId: 7, documentId: 'doc-old', origin: 'https://www.youtube.com' });
  const newDocument = siteContext({ tabId: 7, documentId: 'doc-new', origin: 'https://www.youtube.com' });
  const oldLease = openLease(manager, oldDocument);
  const newLease = openLease(manager, newDocument);
  assert.equal(manager.handleNavigation({ tabId: 7, documentId: 'doc-new' }), 1);
  assert.throws(() => manager.getLease(oldDocument, oldLease.leaseId), (error) => error.code === 'LEASE_NOT_FOUND');
  assert.equal(manager.getLease(newDocument, newLease.leaseId).leaseId, newLease.leaseId);
  assert.equal(manager.handleTabRemoved(7), 1);
  assert.equal(manager.stats().leases, 0);

  const third = openLease(manager, context, 'video-c', 'v3');
  openRequest(manager, context, third, 'req-disabled');
  assert.equal(manager.disableForTab(context.tabId), 1);
  assert.deepEqual(manager.stats(), { leases: 0, activeRequests: 0, totalRequests: 0 });
});

test('lease and request caps reject new work while allowing active slots to be freed', () => {
  const { manager, context } = setup({
    maxLeases: 1,
    maxRequestsPerLease: 3,
    maxActiveRequestsPerLease: 2,
  });
  const lease = openLease(manager, context);
  const first = openRequest(manager, context, lease, 'req-1');
  openRequest(manager, context, lease, 'req-2');
  assert.throws(
    () => openRequest(manager, context, lease, 'req-3'),
    (error) => error.code === 'REQUEST_LIMIT_EXCEEDED',
  );
  manager.cancelRequest(context, { leaseId: lease.leaseId, requestId: first.requestId });
  openRequest(manager, context, lease, 'req-3');
  assert.throws(
    () => openRequest(manager, context, lease, 'req-4'),
    (error) => error.code === 'REQUEST_LIMIT_EXCEEDED',
  );

  const otherContext = siteContext({ tabId: 9, documentId: 'doc-9', origin: 'https://x.com' });
  assert.throws(
    () => openLease(manager, otherContext, 'article-1', 'v1'),
    (error) => error.code === 'LEASE_LIMIT_EXCEEDED',
  );
});

test('commit callbacks must be synchronous and stale commits are rejected after the callback', () => {
  const { manager, context, state } = setup();
  const lease = openLease(manager, context);
  const request = openRequest(manager, context, lease);

  assert.throws(
    () =>
      manager.completeRequest(
        context,
        { leaseId: lease.leaseId, requestId: request.requestId },
        async () => 'async-cache-write',
      ),
    (error) => error.code === 'INVALID_COMMIT',
  );

  assert.throws(
    () =>
      manager.completeRequest(
        context,
        { leaseId: lease.leaseId, requestId: request.requestId },
        () => {
          throw new Error('cache write failed');
        },
      ),
    /cache write failed/,
  );
  assert.throws(
    () =>
      manager.completeRequest(
        context,
        { leaseId: lease.leaseId, requestId: request.requestId },
        () => 'retry-after-failed-commit',
      ),
    (error) => error.code === 'REQUEST_STALE',
  );

  const secondLease = openLease(manager, context, 'video-b', 'v2');
  const secondRequest = openRequest(manager, context, secondLease, 'req-2');
  assert.throws(
    () =>
      manager.completeRequest(
        context,
        { leaseId: secondLease.leaseId, requestId: secondRequest.requestId },
        () => {
          state.settingsVersion = 4;
          return 'wrote-under-old-settings';
        },
      ),
    (error) => error.code === 'REQUEST_STALE',
  );
});

test('page hide and navigation cleanup stay scoped to the tab or document', () => {
  const { manager, context } = setup();
  const otherContext = siteContext({
    tabId: 9,
    documentId: 'doc-9',
    origin: 'https://x.com',
  });
  const leaseA = openLease(manager, context);
  const requestA = openRequest(manager, context, leaseA, 'req-a');
  const leaseB = openLease(manager, otherContext, 'article-1', 'v1');
  const requestB = openRequest(manager, otherContext, leaseB, 'req-b');

  assert.equal(manager.handlePageHidden(context), 1);
  assert.equal(requestA.signal.aborted, true);
  assert.equal(requestA.signal.reason, 'PAGE_HIDDEN');
  assert.equal(requestB.signal.aborted, false);
  assert.equal(manager.getLease(otherContext, leaseB.leaseId).leaseId, leaseB.leaseId);

  assert.equal(manager.handleNavigation({ tabId: 9 }), 1);
  assert.equal(requestB.signal.aborted, true);
  assert.equal(requestB.signal.reason, 'NAVIGATION');
  assert.deepEqual(manager.stats(), { leases: 0, activeRequests: 0, totalRequests: 0 });
});

test('lease id exhaustion and invalid abort controllers fail without leaking partial requests', () => {
  const clock = createClock();
  const contextA = siteContext({ tabId: 7, documentId: 'doc-1' });
  const contextB = siteContext({ tabId: 9, documentId: 'doc-9', origin: 'https://x.com' });
  const duplicateIds = createLeaseManager({
    clock,
    generateId: () => 'same-lease',
    getSettingsVersion: () => 0,
    leaseTtlMs: 1_000,
  });
  const firstLease = duplicateIds.openLease(contextA, {
    contentId: 'video-a',
    contentVersion: 'v1',
  });
  assert.throws(
    () => duplicateIds.openLease(contextB, { contentId: 'article-1', contentVersion: 'v1' }),
    (error) => error.code === 'LEASE_ID_UNAVAILABLE',
  );
  assert.equal(duplicateIds.getLease(contextA, firstLease.leaseId).leaseId, firstLease.leaseId);

  const invalidController = createLeaseManager({
    clock,
    generateId: createIds(),
    getSettingsVersion: () => 0,
    leaseTtlMs: 1_000,
    createAbortController: () => ({}),
  });
  const lease = invalidController.openLease(contextA, {
    contentId: 'video-a',
    contentVersion: 'v1',
  });
  assert.throws(
    () =>
      invalidController.openRequest(contextA, {
        leaseId: lease.leaseId,
        contentId: 'video-a',
        contentVersion: 'v1',
        requestId: 'req-1',
      }),
    (error) => error.code === 'REQUEST_CONTROLLER_INVALID',
  );
  assert.equal(invalidController.stats().activeRequests, 0);
  assert.equal(invalidController.stats().totalRequests, 0);
});

test('failed requests are terminal for that request id and cannot commit', () => {
  const { manager, context } = setup();
  const lease = openLease(manager, context);
  const request = openRequest(manager, context, lease, 'req-fail');
  assert.deepEqual(
    manager.failRequest(context, { leaseId: lease.leaseId, requestId: request.requestId }),
    { failed: true },
  );
  assert.deepEqual(
    manager.failRequest(context, { leaseId: lease.leaseId, requestId: request.requestId }),
    { failed: false },
  );
  assert.throws(
    () =>
      manager.completeRequest(
        context,
        { leaseId: lease.leaseId, requestId: request.requestId },
        () => 'must-not-commit',
      ),
    (error) => error.code === 'REQUEST_STALE',
  );
  assert.throws(
    () => manager.failRequest(context, { leaseId: lease.leaseId, requestId: 'missing' }),
    (error) => error.code === 'REQUEST_NOT_FOUND',
  );
});

test('transactional and guarded commits leave storage unchanged on cancellation or settings change', () => {
  const { manager, context, state, clock } = setup();
  const storage = new Map([['entry-1', 'original']]);

  // 1. Cancellation during prepare prevents commit from running
  const lease1 = openLease(manager, context);
  const req1 = openRequest(manager, context, lease1, 'req-cancel-prepare');
  let commitRan1 = false;
  let rolledBack1 = false;
  assert.throws(
    () =>
      manager.completeRequest(
        context,
        { leaseId: lease1.leaseId, requestId: req1.requestId },
        {
          prepare() {
            manager.cancelRequest(context, { leaseId: lease1.leaseId, requestId: req1.requestId });
            return { key: 'entry-1', next: 'stale-value' };
          },
          commit(_receipt, _guard, staged) {
            commitRan1 = true;
            storage.set(staged.key, staged.next);
          },
          rollback() {
            rolledBack1 = true;
          },
        },
      ),
    (error) => error.code === 'REQUEST_STALE',
  );
  assert.equal(commitRan1, false);
  assert.equal(rolledBack1, true);
  assert.equal(storage.get('entry-1'), 'original');

  // 2. Settings change during prepare prevents commit from running
  const lease2 = openLease(manager, context, 'video-b', 'v1');
  const req2 = openRequest(manager, context, lease2, 'req-settings-prepare');
  let commitRan2 = false;
  assert.throws(
    () =>
      manager.completeRequest(
        context,
        { leaseId: lease2.leaseId, requestId: req2.requestId },
        {
          prepare() {
            state.settingsVersion += 1;
            return { key: 'entry-1', next: 'old-settings-value' };
          },
          commit(_receipt, _guard, staged) {
            commitRan2 = true;
            storage.set(staged.key, staged.next);
          },
        },
      ),
    (error) => error.code === 'REQUEST_STALE',
  );
  assert.equal(commitRan2, false);
  assert.equal(storage.get('entry-1'), 'original');
  assert.equal(req2.signal.aborted, true);
  assert.equal(req2.signal.reason, 'SETTINGS_CHANGED');

  // 3. Guarded callback prevents mutation when cancelled or settings change before write
  const lease3 = openLease(manager, context, 'video-c', 'v1');
  const req3 = openRequest(manager, context, lease3, 'req-guard');
  assert.throws(
    () =>
      manager.completeRequest(
        context,
        { leaseId: lease3.leaseId, requestId: req3.requestId },
        (_receipt, guard) => {
          assert.equal(guard.isValid(), true);
          state.settingsVersion += 1;
          assert.equal(guard.isValid(), false);
          guard.assertValid();
          storage.set('entry-1', 'must-not-write');
        },
      ),
    (error) => error.code === 'REQUEST_STALE',
  );
  assert.equal(storage.get('entry-1'), 'original');

  // 4. Transactional rollback restores storage when settings change during commit
  const lease4 = openLease(manager, context, 'video-d', 'v1');
  const req4 = openRequest(manager, context, lease4, 'req-rollback');
  assert.throws(
    () =>
      manager.completeRequest(
        context,
        { leaseId: lease4.leaseId, requestId: req4.requestId },
        {
          prepare() {
            return { key: 'entry-1', previous: storage.get('entry-1'), next: 'mutated' };
          },
          commit(_receipt, _guard, staged) {
            storage.set(staged.key, staged.next);
            state.settingsVersion += 1;
            return staged;
          },
          rollback(_receipt, staged) {
            storage.set(staged.key, staged.previous);
          },
        },
      ),
    (error) => error.code === 'REQUEST_STALE',
  );
  assert.equal(storage.get('entry-1'), 'original');

  // 5. Expiry during commit triggers rollback and REQUEST_STALE
  const lease5 = openLease(manager, context, 'video-e', 'v1');
  const req5 = openRequest(manager, context, lease5, 'req-expiry-commit');
  assert.throws(
    () =>
      manager.completeRequest(
        context,
        { leaseId: lease5.leaseId, requestId: req5.requestId },
        {
          prepare() {
            return { key: 'entry-1', previous: storage.get('entry-1'), next: 'expired-write' };
          },
          commit(_receipt, _guard, staged) {
            storage.set(staged.key, staged.next);
            clock.set(lease5.expiresAt);
            return staged;
          },
          rollback(_receipt, staged) {
            storage.set(staged.key, staged.previous);
          },
        },
      ),
    (error) => error.code === 'REQUEST_STALE',
  );
  assert.equal(storage.get('entry-1'), 'original');

  // 6. Re-entrant commit on the same request is rejected
  const lease6 = openLease(manager, context, 'video-f', 'v1');
  const req6 = openRequest(manager, context, lease6, 'req-reentrant');
  assert.throws(
    () =>
      manager.completeRequest(
        context,
        { leaseId: lease6.leaseId, requestId: req6.requestId },
        () =>
          manager.completeRequest(
            context,
            { leaseId: lease6.leaseId, requestId: req6.requestId },
            () => 'nested',
          ),
      ),
    (error) => error.code === 'DUPLICATE_REQUEST',
  );
});

test('async transactional commit rolls back or skips writes when invalidated before or during commit', async () => {
  const { manager, context, state } = setup();
  const kv = createMemoryKv({ 'cache.item': 'initial' });

  // Cancelled during async prepare -> commit never runs, kv unchanged
  const lease1 = openLease(manager, context, 'video-async-1', 'v1');
  const req1 = openRequest(manager, context, lease1, 'req-async-1');
  let asyncCommitRan = false;
  await assert.rejects(
    manager.completeRequestAsync(
      context,
      { leaseId: lease1.leaseId, requestId: req1.requestId },
      {
        async prepare() {
          const expected = await kv.getRaw('cache.item');
          manager.cancelRequest(context, { leaseId: lease1.leaseId, requestId: req1.requestId });
          return { expected, next: 'stale-async' };
        },
        async commit(_receipt, _guard, staged) {
          asyncCommitRan = true;
          await kv.compareAndSet('cache.item', staged.expected, staged.next);
        },
      },
    ),
    (error) => error.code === 'REQUEST_STALE',
  );
  assert.equal(asyncCommitRan, false);
  assert.equal(await kv.getRaw('cache.item'), 'initial');

  // Settings change during async CAS commit -> rollback restores kv
  const lease2 = openLease(manager, context, 'video-async-2', 'v1');
  const req2 = openRequest(manager, context, lease2, 'req-async-2');
  await assert.rejects(
    manager.completeRequestAsync(
      context,
      { leaseId: lease2.leaseId, requestId: req2.requestId },
      {
        async prepare() {
          return { expected: await kv.getRaw('cache.item'), next: 'mutated-async' };
        },
        async commit(_receipt, _guard, staged) {
          const ok = await kv.compareAndSet('cache.item', staged.expected, staged.next);
          assert.equal(ok, true);
          state.settingsVersion += 1;
          manager.handleSettingsCommitted(state.settingsVersion);
          return staged;
        },
        async rollback(_receipt, staged) {
          await kv.compareAndSet('cache.item', staged.next, staged.expected);
        },
      },
    ),
    (error) => error.code === 'REQUEST_STALE',
  );
  assert.equal(await kv.getRaw('cache.item'), 'initial');

  // Valid async transactional commit succeeds
  const lease3 = openLease(manager, context, 'video-async-3', 'v1');
  const req3 = openRequest(manager, context, lease3, 'req-async-3');
  const result = await manager.completeRequestAsync(
    context,
    { leaseId: lease3.leaseId, requestId: req3.requestId },
    {
      async prepare() {
        return { expected: await kv.getRaw('cache.item'), next: 'fresh-async' };
      },
      async commit(_receipt, guard, staged) {
        guard.assertValid();
        const ok = await kv.compareAndSet('cache.item', staged.expected, staged.next);
        assert.equal(ok, true);
        return staged.next;
      },
    },
  );
  assert.equal(result.value, 'fresh-async');
  assert.equal(await kv.getRaw('cache.item'), 'fresh-async');
});
