import { TrustError } from './errors.mjs';
import {
  MESSAGE_TYPES,
  assertRoleCapability,
  createErrorResponse,
  resolveLimits,
  validateEnvelope,
} from './protocol.mjs';
import { resolveSenderContext } from './sender-context.mjs';

export function createMessageService(options = {}) {
  const {
    settingsStore,
    secretVault,
    leaseManager,
    connectionTest = undefined,
    permissions = undefined,
    policy,
    clock,
    limits: limitOverrides = {},
    redact: redactOption = undefined,
    onTranslationRequested = undefined,
  } = options;

  if (
    !settingsStore ||
    typeof settingsStore.getSnapshot !== 'function' ||
    typeof settingsStore.commit !== 'function' ||
    typeof settingsStore.projectForSite !== 'function'
  ) {
    throw new TypeError('Message service requires a settings store.');
  }
  if (
    !secretVault ||
    typeof secretVault.getStatus !== 'function' ||
    typeof secretVault.setSecret !== 'function' ||
    typeof secretVault.clearSecret !== 'function'
  ) {
    throw new TypeError('Message service requires a trusted secret vault.');
  }
  if (
    !leaseManager ||
    typeof leaseManager.openLease !== 'function' ||
    typeof leaseManager.closeLease !== 'function' ||
    typeof leaseManager.getLease !== 'function' ||
    typeof leaseManager.openRequest !== 'function' ||
    typeof leaseManager.cancelRequest !== 'function' ||
    typeof leaseManager.handleSettingsCommitted !== 'function'
  ) {
    throw new TypeError('Message service requires a lease manager.');
  }
  if (!clock || typeof clock.now !== 'function') {
    throw new TypeError('Message service requires a clock.');
  }
  if (policy === null || typeof policy !== 'object') {
    throw new TypeError('Message service requires a sender policy.');
  }

  const limits = resolveLimits(limitOverrides);
  const redact =
    typeof redactOption === 'function'
      ? redactOption
      : typeof secretVault.redact === 'function'
        ? secretVault.redact
        : (value) => value;

  function safeRedact(value) {
    try {
      return String(redact(value));
    } catch {
      return 'Request rejected.';
    }
  }

  async function dispatch(envelope, context, handleOptions) {
    const { type, payload } = envelope;

    switch (type) {
      case MESSAGE_TYPES.LEASE_OPEN: {
        const lease = leaseManager.openLease(context, payload);
        const snapshot = await settingsStore.getSnapshot();
        if (snapshot.version !== lease.settingsVersion) {
          try {
            leaseManager.closeLease(context, lease.leaseId, 'SETTINGS_CHANGED');
          } catch {
            // The lease is already unusable; the stale error below is authoritative.
          }
          throw new TrustError(
            'LEASE_STALE',
            'Settings changed while opening the translation lease.',
          );
        }
        return {
          lease,
          settings: settingsStore.projectForSite(snapshot),
        };
      }

      case MESSAGE_TYPES.LEASE_CLOSE:
        return leaseManager.closeLease(context, payload.leaseId);

      case MESSAGE_TYPES.TRANSLATION_SUBMIT: {
        const request = leaseManager.openRequest(context, {
          leaseId: payload.leaseId,
          contentId: payload.contentId,
          contentVersion: payload.contentVersion,
          requestId: envelope.id,
        });
        const work = Object.freeze({
          leaseId: request.leaseId,
          requestId: request.requestId,
          contentId: request.contentId,
          contentVersion: request.contentVersion,
          settingsVersion: request.settingsVersion,
          generation: request.generation,
          text: payload.text,
        });
        const hook =
          typeof handleOptions.onTranslationRequested === 'function'
            ? handleOptions.onTranslationRequested
            : onTranslationRequested;
        if (typeof hook === 'function') {
          try {
            await hook(work, request.signal);
          } catch {
            try {
              leaseManager.failRequest(context, {
                leaseId: request.leaseId,
                requestId: request.requestId,
              });
            } catch {
              // Failure cleanup is best effort; the original error is reported below.
            }
            throw new TrustError(
              'TRANSLATION_UNAVAILABLE',
              'Translation work could not be scheduled.',
            );
          }
        }
        return {
          accepted: true,
          leaseId: request.leaseId,
          requestId: request.requestId,
          settingsVersion: request.settingsVersion,
          generation: request.generation,
        };
      }

      case MESSAGE_TYPES.TRANSLATION_CANCEL:
        return leaseManager.cancelRequest(context, payload);

      case MESSAGE_TYPES.SETTINGS_READ_PUBLIC: {
        const lease = leaseManager.getLease(context, payload.leaseId);
        const snapshot = await settingsStore.getSnapshot();
        if (snapshot.version !== lease.settingsVersion) {
          throw new TrustError('LEASE_STALE', 'Settings changed for this translation lease.');
        }
        return settingsStore.projectForSite(snapshot);
      }

      case MESSAGE_TYPES.SETTINGS_GET:
        return settingsStore.getSnapshot();

      case MESSAGE_TYPES.SETTINGS_COMMIT: {
        const commitOptions =
          payload.baseVersion !== undefined ? { baseVersion: payload.baseVersion } : {};
        const snapshot = await settingsStore.commit(payload.patch, commitOptions);
        leaseManager.handleSettingsCommitted(snapshot.version);
        return snapshot;
      }

      case MESSAGE_TYPES.SECRETS_STATUS:
        return secretVault.getStatus(payload.providerId);

      case MESSAGE_TYPES.SECRETS_SET:
        return secretVault.setSecret(payload.providerId, payload.value);

      case MESSAGE_TYPES.SECRETS_CLEAR:
        return secretVault.clearSecret(payload.providerId);

      case MESSAGE_TYPES.CONNECTION_TEST_RUN: {
        if (connectionTest === undefined || typeof connectionTest.run !== 'function') {
          throw new TrustError('UNAVAILABLE', 'Connection tests are not available.');
        }
        if (payload.baseUrl !== undefined) {
          if (
            permissions === undefined ||
            typeof permissions.assertAuthorized !== 'function'
          ) {
            throw new TrustError('UNAVAILABLE', 'Permissions are not available.');
          }
          await permissions.assertAuthorized(payload.baseUrl);
        }
        return connectionTest.run(payload);
      }

      case MESSAGE_TYPES.PERMISSIONS_STATUS: {
        if (permissions === undefined) {
          throw new TrustError('UNAVAILABLE', 'Permissions are not available.');
        }
        if (payload.origin !== undefined) {
          return permissions.getStatus(payload.origin);
        }
        return {
          fixedOrigins: permissions.fixedOrigins,
          statuses: await permissions.getKnownStatuses(),
        };
      }

      case MESSAGE_TYPES.PERMISSIONS_REQUEST: {
        if (permissions === undefined) {
          throw new TrustError('UNAVAILABLE', 'Permissions are not available.');
        }
        return permissions.request(payload.origin, {
          userGesture: handleOptions.userGesture === true,
        });
      }

      case MESSAGE_TYPES.PERMISSIONS_REVOKE: {
        if (permissions === undefined) {
          throw new TrustError('UNAVAILABLE', 'Permissions are not available.');
        }
        return permissions.revoke(payload.origin);
      }

      default:
        throw new TrustError('UNKNOWN_TYPE', 'Unknown message type.');
    }
  }

  return Object.freeze({
    async handle(rawMessage, sender, handleOptions = {}) {
      if (
        handleOptions === null ||
        typeof handleOptions !== 'object' ||
        Array.isArray(handleOptions)
      ) {
        handleOptions = {};
      }
      let messageId = null;
      try {
        const now = clock.now();
        if (!Number.isFinite(now)) {
          throw new TrustError('CLOCK_INVALID', 'Clock returned an invalid timestamp.');
        }
        const envelope = validateEnvelope(rawMessage, {
          limits,
          now,
        });
        messageId = envelope.id;
        const context = resolveSenderContext(sender, policy);
        assertRoleCapability(context.role, envelope.type);
        const value = await dispatch(envelope, context, handleOptions);
        return { ok: true, id: envelope.id, value };
      } catch (error) {
        return createErrorResponse(error, {
          redact: safeRedact,
          id: messageId,
        });
      }
    },
  });
}
