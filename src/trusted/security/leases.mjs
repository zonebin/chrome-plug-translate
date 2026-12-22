import { TrustError } from './errors.mjs';
import {
  assertPlainObject,
  assertPositiveInteger,
  assertString,
  identifiers,
  isPlainObject,
} from './validation.mjs';

const DEFAULT_CAPS = Object.freeze({
  maxLeases: 256,
  maxRequestsPerLease: 512,
  maxActiveRequestsPerLease: 64,
});

function assertSiteContext(context) {
  if (
    !isPlainObject(context) ||
    context.role !== 'site' ||
    !Number.isSafeInteger(context.tabId) ||
    context.tabId < 0 ||
    typeof context.documentId !== 'string' ||
    !identifiers.token.test(context.documentId)
  ) {
    throw new TrustError('FORBIDDEN_OPERATION', 'A verified site context is required.');
  }
}

function assertLeaseId(value) {
  return assertString(value, 'leaseId', { maxChars: 128, pattern: identifiers.token });
}

function assertRequestId(value) {
  return assertString(value, 'requestId', { maxChars: 128, pattern: identifiers.token });
}

function assertContentId(value, name) {
  return assertString(value, name, { maxChars: 128, pattern: identifiers.token });
}

export function createLeaseManager(options = {}) {
  const {
    clock,
    generateId,
    getSettingsVersion,
    leaseTtlMs,
    maxLeases = DEFAULT_CAPS.maxLeases,
    maxRequestsPerLease = DEFAULT_CAPS.maxRequestsPerLease,
    maxActiveRequestsPerLease = DEFAULT_CAPS.maxActiveRequestsPerLease,
    createAbortController = () => new AbortController(),
  } = options;

  if (!clock || typeof clock.now !== 'function') {
    throw new TypeError('Lease manager requires a clock.');
  }
  if (typeof generateId !== 'function') {
    throw new TypeError('Lease manager requires a lease id generator.');
  }
  if (typeof getSettingsVersion !== 'function') {
    throw new TypeError('Lease manager requires a settings version source.');
  }
  assertPositiveInteger(leaseTtlMs, 'leaseTtlMs');
  assertPositiveInteger(maxLeases, 'maxLeases');
  assertPositiveInteger(maxRequestsPerLease, 'maxRequestsPerLease');
  assertPositiveInteger(maxActiveRequestsPerLease, 'maxActiveRequestsPerLease');
  if (typeof createAbortController !== 'function') {
    throw new TypeError('createAbortController must be a function.');
  }

  const leases = new Map();
  const inCommit = new WeakSet();

  function isThenable(value) {
    return (
      value !== null &&
      (typeof value === 'object' || typeof value === 'function') &&
      typeof value.then === 'function'
    );
  }

  function assertSyncFunction(fn, name) {
    if (fn.constructor?.name === 'AsyncFunction') {
      throw new TrustError('INVALID_COMMIT', `${name} must be synchronous.`);
    }
  }

  function normalizeCommit(commitOrTx, { allowAsync }) {
    if (typeof commitOrTx === 'function') {
      if (!allowAsync) assertSyncFunction(commitOrTx, 'Commit callback');
      return { prepare: undefined, commit: commitOrTx, rollback: undefined };
    }
    if (isPlainObject(commitOrTx) && typeof commitOrTx.commit === 'function') {
      const { prepare, commit, rollback } = commitOrTx;
      if (prepare !== undefined && typeof prepare !== 'function') {
        throw new TypeError('Transactional commit prepare must be a function.');
      }
      if (rollback !== undefined && typeof rollback !== 'function') {
        throw new TypeError('Transactional commit rollback must be a function.');
      }
      if (!allowAsync) {
        if (prepare !== undefined) assertSyncFunction(prepare, 'Commit prepare callback');
        assertSyncFunction(commit, 'Commit callback');
        if (rollback !== undefined) assertSyncFunction(rollback, 'Commit rollback callback');
      }
      return { prepare, commit, rollback };
    }
    throw new TypeError('commitResult must be a function or transactional commit object.');
  }

  function evaluateCommitValidity(lease, record) {
    let currentNow;
    try {
      currentNow = now();
    } catch {
      return { valid: false, reason: 'CLOCK_INVALID' };
    }
    if (leases.get(lease.leaseId) !== lease) {
      return { valid: false, reason: 'LEASE_CLOSED' };
    }
    if (currentNow >= lease.expiresAt) {
      removeLease(lease, 'LEASE_EXPIRED');
      return { valid: false, reason: 'LEASE_EXPIRED' };
    }
    if (lease.state !== 'active') {
      return { valid: false, reason: 'LEASE_STALE' };
    }
    let version;
    try {
      version = currentSettingsVersion();
    } catch {
      return { valid: false, reason: 'SETTINGS_VERSION_INVALID' };
    }
    if (lease.settingsVersion !== version) {
      lease.state = 'stale';
      abortActiveRequests(lease, 'SETTINGS_CHANGED');
      return { valid: false, reason: 'SETTINGS_CHANGED' };
    }
    if (record.controller.signal.aborted || record.state !== 'active') {
      return { valid: false, reason: record.abortReason ?? 'REQUEST_STALE' };
    }
    return { valid: true, reason: null };
  }

  function prepareCompletion(context, payload, commitOrTx, { allowAsync }) {
    assertSiteContext(context);
    assertPlainObject(payload, 'completion payload');
    const requestId = assertRequestId(payload.requestId);
    const leaseId = assertLeaseId(payload.leaseId);
    const tx = normalizeCommit(commitOrTx, { allowAsync });

    const lease = assertLeaseFresh(findLeaseForSender(context, leaseId));
    const record = lease.requests.get(requestId);
    if (record === undefined) {
      throw new TrustError('REQUEST_NOT_FOUND', 'Translation request was not found.');
    }
    if (inCommit.has(record)) {
      throw new TrustError('DUPLICATE_REQUEST', 'Translation result commit is already in progress.');
    }
    if (record.state === 'cancelled' || record.state === 'aborted' || record.controller.signal.aborted) {
      throw new TrustError('REQUEST_ABORTED', 'Translation request was cancelled or superseded.');
    }
    if (record.state === 'completed') {
      throw new TrustError('DUPLICATE_REQUEST', 'Translation result was already committed.');
    }
    if (record.state !== 'active') {
      throw new TrustError('REQUEST_STALE', 'Translation request is no longer active.');
    }

    const receipt = Object.freeze({
      leaseId: lease.leaseId,
      requestId,
      contentId: lease.contentId,
      contentVersion: lease.contentVersion,
      settingsVersion: lease.settingsVersion,
      generation: record.generation,
    });

    const guard = Object.freeze({
      receipt,
      signal: record.controller.signal,
      isValid() {
        return evaluateCommitValidity(lease, record).valid;
      },
      assertValid() {
        const status = evaluateCommitValidity(lease, record);
        if (!status.valid) {
          throw new TrustError(
            'REQUEST_STALE',
            'Translation result became stale before commit.',
          );
        }
      },
    });

    return { lease, record, receipt, guard, tx };
  }

  function markStaleAfterCommit(record, reason) {
    if (record.state === 'active') {
      record.state = 'aborted';
      record.abortReason = reason ?? 'STALE_AFTER_COMMIT';
    }
  }

  function completeRequest(context, payload, commitResult) {
    const { lease, record, receipt, guard, tx } = prepareCompletion(
      context,
      payload,
      commitResult,
      { allowAsync: false },
    );

    inCommit.add(record);
    try {
      let prepared;
      if (tx.prepare !== undefined) {
        try {
          prepared = tx.prepare(receipt, guard);
        } catch (error) {
          if (record.state === 'active') record.state = 'failed';
          throw error;
        }
        if (isThenable(prepared)) {
          if (record.state === 'active') record.state = 'failed';
          throw new TrustError('INVALID_COMMIT', 'Commit prepare callback must be synchronous.');
        }
        const preStatus = evaluateCommitValidity(lease, record);
        if (!preStatus.valid) {
          markStaleAfterCommit(record, 'STALE_BEFORE_COMMIT');
          if (tx.rollback !== undefined) {
            try {
              tx.rollback(receipt, undefined, { phase: 'prepare', prepared });
            } catch {
              // Best-effort rollback; stale error below is authoritative.
            }
          }
          throw new TrustError('REQUEST_STALE', 'Translation result became stale before commit.');
        }
      }

      const preCommitStatus = evaluateCommitValidity(lease, record);
      if (!preCommitStatus.valid) {
        markStaleAfterCommit(record, 'STALE_BEFORE_COMMIT');
        throw new TrustError('REQUEST_STALE', 'Translation result became stale before commit.');
      }

      let value;
      try {
        value = tx.commit(receipt, guard, prepared);
      } catch (error) {
        const postErrorStatus = evaluateCommitValidity(lease, record);
        if (!postErrorStatus.valid) {
          markStaleAfterCommit(record, 'STALE_AFTER_COMMIT');
          if (tx.rollback !== undefined) {
            try {
              tx.rollback(receipt, undefined, { phase: 'commit', prepared });
            } catch {
              // Best-effort rollback; original error is preserved below.
            }
          }
        } else if (record.state === 'active') {
          record.state = 'failed';
        }
        throw error;
      }
      if (isThenable(value)) {
        if (record.state === 'active') record.state = 'failed';
        throw new TrustError('INVALID_COMMIT', 'Commit callback must be synchronous.');
      }

      const postStatus = evaluateCommitValidity(lease, record);
      if (!postStatus.valid) {
        markStaleAfterCommit(record, 'STALE_AFTER_COMMIT');
        if (tx.rollback !== undefined) {
          try {
            tx.rollback(receipt, value, { phase: 'commit', prepared });
          } catch {
            // Best-effort rollback; stale error below is authoritative.
          }
        }
        throw new TrustError('REQUEST_STALE', 'Translation result became stale during commit.');
      }

      record.state = 'completed';
      record.completedAt = now();
      return { receipt, value };
    } finally {
      inCommit.delete(record);
    }
  }

  async function completeRequestAsync(context, payload, commitResult) {
    const { lease, record, receipt, guard, tx } = prepareCompletion(
      context,
      payload,
      commitResult,
      { allowAsync: true },
    );

    inCommit.add(record);
    try {
      let prepared;
      if (tx.prepare !== undefined) {
        try {
          prepared = await tx.prepare(receipt, guard);
        } catch (error) {
          if (record.state === 'active') record.state = 'failed';
          throw error;
        }
        const preStatus = evaluateCommitValidity(lease, record);
        if (!preStatus.valid) {
          markStaleAfterCommit(record, 'STALE_BEFORE_COMMIT');
          if (tx.rollback !== undefined) {
            try {
              await tx.rollback(receipt, undefined, { phase: 'prepare', prepared });
            } catch {
              // Best-effort rollback; stale error below is authoritative.
            }
          }
          throw new TrustError('REQUEST_STALE', 'Translation result became stale before commit.');
        }
      }

      const preCommitStatus = evaluateCommitValidity(lease, record);
      if (!preCommitStatus.valid) {
        markStaleAfterCommit(record, 'STALE_BEFORE_COMMIT');
        throw new TrustError('REQUEST_STALE', 'Translation result became stale before commit.');
      }

      let value;
      try {
        value = await tx.commit(receipt, guard, prepared);
      } catch (error) {
        const postErrorStatus = evaluateCommitValidity(lease, record);
        if (!postErrorStatus.valid) {
          markStaleAfterCommit(record, 'STALE_AFTER_COMMIT');
          if (tx.rollback !== undefined) {
            try {
              await tx.rollback(receipt, undefined, { phase: 'commit', prepared });
            } catch {
              // Best-effort rollback; original error is preserved below.
            }
          }
        } else if (record.state === 'active') {
          record.state = 'failed';
        }
        throw error;
      }

      const postStatus = evaluateCommitValidity(lease, record);
      if (!postStatus.valid) {
        markStaleAfterCommit(record, 'STALE_AFTER_COMMIT');
        if (tx.rollback !== undefined) {
          try {
            await tx.rollback(receipt, value, { phase: 'commit', prepared });
          } catch {
            // Best-effort rollback; stale error below is authoritative.
          }
        }
        throw new TrustError('REQUEST_STALE', 'Translation result became stale during commit.');
      }

      record.state = 'completed';
      record.completedAt = now();
      return { receipt, value };
    } finally {
      inCommit.delete(record);
    }
  }

  function now() {
    const value = clock.now();
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TrustError('CLOCK_INVALID', 'Clock returned an invalid timestamp.');
    }
    return value;
  }

  function currentSettingsVersion() {
    const version = getSettingsVersion();
    if (!Number.isSafeInteger(version) || version < 0) {
      throw new TrustError('SETTINGS_VERSION_INVALID', 'Settings version is unavailable.');
    }
    return version;
  }

  function abortActiveRequests(lease, reason) {
    for (const request of lease.requests.values()) {
      if (request.state === 'active') {
        request.state = 'aborted';
        request.abortReason = reason;
        try {
          request.controller.abort(reason);
        } catch {
          // The abort signal is already unusable; request state still blocks completion.
        }
      }
    }
  }

  function removeLease(lease, reason) {
    abortActiveRequests(lease, reason);
    lease.state = 'closed';
    leases.delete(lease.leaseId);
  }

  function sweepExpired(currentNow) {
    let removed = 0;
    for (const lease of [...leases.values()]) {
      if (currentNow >= lease.expiresAt) {
        removeLease(lease, 'LEASE_EXPIRED');
        removed += 1;
      }
    }
    return removed;
  }

  function descriptorOf(lease) {
    return Object.freeze({
      leaseId: lease.leaseId,
      contentId: lease.contentId,
      contentVersion: lease.contentVersion,
      settingsVersion: lease.settingsVersion,
      createdAt: lease.createdAt,
      expiresAt: lease.expiresAt,
    });
  }

  function findLeaseForSender(context, leaseId) {
    assertSiteContext(context);
    const id = assertLeaseId(leaseId);
    const currentNow = now();
    const existing = leases.get(id);
    if (existing !== undefined && currentNow >= existing.expiresAt) {
      removeLease(existing, 'LEASE_EXPIRED');
      throw new TrustError('LEASE_EXPIRED', 'Translation lease has expired.');
    }
    sweepExpired(currentNow);
    const lease = leases.get(id);
    if (lease === undefined) {
      throw new TrustError('LEASE_NOT_FOUND', 'Translation lease was not found.');
    }
    if (
      lease.tabId !== context.tabId ||
      lease.documentId !== context.documentId ||
      (context.frameId !== undefined && lease.frameId !== context.frameId) ||
      (context.origin !== undefined && lease.origin !== context.origin)
    ) {
      throw new TrustError('LEASE_SENDER_MISMATCH', 'Translation lease belongs to another page.');
    }
    return lease;
  }

  function assertLeaseFresh(lease) {
    if (lease.state !== 'active') {
      throw new TrustError('LEASE_STALE', 'Translation lease is no longer active.');
    }
    if (lease.settingsVersion !== currentSettingsVersion()) {
      lease.state = 'stale';
      abortActiveRequests(lease, 'SETTINGS_CHANGED');
      throw new TrustError('LEASE_STALE', 'Settings changed for this translation lease.');
    }
    return lease;
  }

  function validateSubmission(context, identity) {
    assertPlainObject(identity, 'submission identity');
    const leaseId = assertLeaseId(identity.leaseId);
    const contentId = assertContentId(identity.contentId, 'contentId');
    const contentVersion = assertContentId(identity.contentVersion, 'contentVersion');
    const lease = assertLeaseFresh(findLeaseForSender(context, leaseId));
    if (lease.contentId !== contentId || lease.contentVersion !== contentVersion) {
      throw new TrustError('LEASE_STALE', 'Submission does not match the lease content.');
    }
    return lease;
  }

  function nextLeaseId() {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidate = generateId('lease');
      if (
        typeof candidate === 'string' &&
        identifiers.token.test(candidate) &&
        !leases.has(candidate)
      ) {
        return candidate;
      }
    }
    throw new TrustError('LEASE_ID_UNAVAILABLE', 'A unique lease id could not be allocated.');
  }

  function openLease(context, payload) {
    assertSiteContext(context);
    assertPlainObject(payload, 'lease payload');
    const contentId = assertContentId(payload.contentId, 'contentId');
    const contentVersion = assertContentId(payload.contentVersion, 'contentVersion');
    const createdNow = now();
    sweepExpired(createdNow);

    for (const existing of [...leases.values()]) {
      if (
        existing.tabId === context.tabId &&
        existing.documentId === context.documentId
      ) {
        removeLease(existing, 'SUPERSEDED');
      }
    }
    if (leases.size >= maxLeases) {
      throw new TrustError('LEASE_LIMIT_EXCEEDED', 'Too many active translation leases.');
    }

    const lease = {
      leaseId: nextLeaseId(),
      tabId: context.tabId,
      documentId: context.documentId,
      frameId: context.frameId ?? 0,
      origin: context.origin,
      contentId,
      contentVersion,
      settingsVersion: currentSettingsVersion(),
      createdAt: createdNow,
      expiresAt: createdNow + leaseTtlMs,
      requests: new Map(),
      generationCounter: 0,
      state: 'active',
    };
    leases.set(lease.leaseId, lease);
    return descriptorOf(lease);
  }

  function getLease(context, leaseId) {
    const lease = assertLeaseFresh(findLeaseForSender(context, leaseId));
    return descriptorOf(lease);
  }

  function closeLease(context, leaseId, reason = 'CLOSED') {
    let lease;
    try {
      lease = findLeaseForSender(context, leaseId);
    } catch (error) {
      if (
        error instanceof TrustError &&
        (error.code === 'LEASE_NOT_FOUND' || error.code === 'LEASE_EXPIRED')
      ) {
        return { leaseId, closed: false };
      }
      throw error;
    }
    removeLease(lease, reason);
    return { leaseId, closed: true };
  }

  function openRequest(context, payload) {
    assertSiteContext(context);
    assertPlainObject(payload, 'request payload');
    const requestId = assertRequestId(payload.requestId);
    const lease = validateSubmission(context, payload);
    if (lease.requests.has(requestId)) {
      throw new TrustError('DUPLICATE_REQUEST', 'Translation request id was already used.');
    }
    if (lease.requests.size >= maxRequestsPerLease) {
      throw new TrustError('REQUEST_LIMIT_EXCEEDED', 'Too many requests in this lease.');
    }
    let activeCount = 0;
    for (const request of lease.requests.values()) {
      if (request.state === 'active') activeCount += 1;
    }
    if (activeCount >= maxActiveRequestsPerLease) {
      throw new TrustError('REQUEST_LIMIT_EXCEEDED', 'Too many active requests in this lease.');
    }

    const controller = createAbortController();
    if (
      !controller ||
      !controller.signal ||
      typeof controller.abort !== 'function'
    ) {
      throw new TrustError('REQUEST_CONTROLLER_INVALID', 'Request controller is invalid.');
    }
    lease.generationCounter += 1;
    const generation = `${lease.leaseId}:${lease.settingsVersion}:${lease.generationCounter}`;
    const record = {
      requestId,
      controller,
      state: 'active',
      createdAt: now(),
      generation,
    };
    lease.requests.set(requestId, record);

    return Object.freeze({
      leaseId: lease.leaseId,
      requestId,
      contentId: lease.contentId,
      contentVersion: lease.contentVersion,
      settingsVersion: lease.settingsVersion,
      generation,
      signal: controller.signal,
    });
  }

  function cancelRequest(context, payload) {
    assertSiteContext(context);
    assertPlainObject(payload, 'cancel payload');
    const requestId = assertRequestId(payload.requestId);
    const lease = findLeaseForSender(context, payload.leaseId);
    const record = lease.requests.get(requestId);
    if (record === undefined) {
      throw new TrustError('REQUEST_NOT_FOUND', 'Translation request was not found.');
    }
    if (record.state !== 'active') {
      return { canceled: false };
    }
    record.state = 'cancelled';
    record.abortReason = 'CANCELLED';
    try {
      record.controller.abort('CANCELLED');
    } catch {
      // State transition above still prevents completion.
    }
    return { canceled: true };
  }

  function failRequest(context, payload) {
    assertSiteContext(context);
    assertPlainObject(payload, 'failure payload');
    const requestId = assertRequestId(payload.requestId);
    const lease = findLeaseForSender(context, payload.leaseId);
    const record = lease.requests.get(requestId);
    if (record === undefined) {
      throw new TrustError('REQUEST_NOT_FOUND', 'Translation request was not found.');
    }
    if (record.state !== 'active') {
      return { failed: false };
    }
    record.state = 'failed';
    return { failed: true };
  }

  function handleSettingsCommitted(version) {
    if (!Number.isSafeInteger(version) || version < 0) {
      throw new TypeError('Settings version must be a non-negative integer.');
    }
    let changed = 0;
    for (const lease of leases.values()) {
      if (lease.settingsVersion !== version && lease.state === 'active') {
        lease.state = 'stale';
        abortActiveRequests(lease, 'SETTINGS_CHANGED');
        changed += 1;
      }
    }
    return changed;
  }

  function closeForTab(tabId, reason, documentId = undefined) {
    if (!Number.isSafeInteger(tabId) || tabId < 0) {
      throw new TypeError('Tab id must be a non-negative integer.');
    }
    if (documentId !== undefined) {
      assertString(documentId, 'documentId', { maxChars: 128, pattern: identifiers.token });
    }
    let changed = 0;
    for (const lease of [...leases.values()]) {
      if (
        lease.tabId === tabId &&
        (documentId === undefined || lease.documentId !== documentId)
      ) {
        removeLease(lease, reason);
        changed += 1;
      }
    }
    return changed;
  }

  return Object.freeze({
    openLease,
    getLease,
    closeLease,
    openRequest,
    cancelRequest,
    failRequest,
    completeRequest,
    completeRequestAsync,
    handleSettingsCommitted,
    handlePageHidden(context) {
      assertSiteContext(context);
      return closeForTab(context.tabId, 'PAGE_HIDDEN', undefined);
    },
    handleContentChanged(context) {
      assertSiteContext(context);
      let changed = 0;
      for (const lease of [...leases.values()]) {
        if (lease.tabId === context.tabId && lease.documentId === context.documentId) {
          removeLease(lease, 'CONTENT_CHANGED');
          changed += 1;
        }
      }
      return changed;
    },
    handleNavigation(event = {}) {
      if (!isPlainObject(event)) {
        throw new TypeError('Navigation event must be a plain object.');
      }
      return closeForTab(event.tabId, 'NAVIGATION', event.documentId);
    },
    handleTabRemoved(tabId) {
      return closeForTab(tabId, 'TAB_CLOSED');
    },
    disableForTab(tabId) {
      return closeForTab(tabId, 'FEATURE_DISABLED');
    },
    sweepExpired() {
      return sweepExpired(now());
    },
    stats() {
      let activeRequests = 0;
      let totalRequests = 0;
      for (const lease of leases.values()) {
        for (const request of lease.requests.values()) {
          totalRequests += 1;
          if (request.state === 'active') activeRequests += 1;
        }
      }
      return { leases: leases.size, activeRequests, totalRequests };
    },
  });
}
