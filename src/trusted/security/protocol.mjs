import { TrustError } from './errors.mjs';
import {
  assertExactKeys,
  assertHttpsUrl,
  assertModelName,
  assertNoForbiddenSettingFields,
  assertPlainObject,
  assertProviderId,
  assertSettingKey,
  assertString,
  assertText,
  cloneJson,
  deepFreeze,
  identifiers,
  isPlainObject,
  measureSerializedBytes,
  scanValue,
  utf8Bytes,
} from './validation.mjs';

export const PROTOCOL_VERSION = 1;

export const MESSAGE_TYPES = Object.freeze({
  LEASE_OPEN: 'lease.open',
  LEASE_CLOSE: 'lease.close',
  TRANSLATION_SUBMIT: 'translation.submit',
  TRANSLATION_CANCEL: 'translation.cancel',
  SETTINGS_READ_PUBLIC: 'settings.readPublic',
  SETTINGS_GET: 'settings.get',
  SETTINGS_COMMIT: 'settings.commit',
  SECRETS_STATUS: 'secrets.status',
  SECRETS_SET: 'secrets.set',
  SECRETS_CLEAR: 'secrets.clear',
  CONNECTION_TEST_RUN: 'connectionTest.run',
  PERMISSIONS_STATUS: 'permissions.status',
  PERMISSIONS_REQUEST: 'permissions.request',
  PERMISSIONS_REVOKE: 'permissions.revoke',
});

const TYPE_VALUES = new Set(Object.values(MESSAGE_TYPES));

export const PROTOCOL_LIMITS = Object.freeze({
  maxEnvelopeBytes: 64 * 1024,
  maxTextChars: 8000,
  maxTextBytes: 24 * 1024,
  maxPatchBytes: 8 * 1024,
  maxPatchKeys: 64,
  maxFieldChars: 512,
  maxStringChars: 16 * 1024,
  maxSecretChars: 4096,
  maxSecretBytes: 4096,
  maxDepth: 6,
  maxKeys: 64,
  maxArrayLength: 32,
  maxNodes: 512,
  maxMessageAgeMs: 30_000,
  maxFutureSkewMs: 5_000,
});

export const ROLE_CAPABILITIES = Object.freeze({
  site: Object.freeze([
    MESSAGE_TYPES.LEASE_OPEN,
    MESSAGE_TYPES.LEASE_CLOSE,
    MESSAGE_TYPES.TRANSLATION_SUBMIT,
    MESSAGE_TYPES.TRANSLATION_CANCEL,
    MESSAGE_TYPES.SETTINGS_READ_PUBLIC,
  ]),
  extension_page: Object.freeze([
    MESSAGE_TYPES.SETTINGS_GET,
    MESSAGE_TYPES.SETTINGS_COMMIT,
    MESSAGE_TYPES.SECRETS_STATUS,
    MESSAGE_TYPES.SECRETS_SET,
    MESSAGE_TYPES.SECRETS_CLEAR,
    MESSAGE_TYPES.CONNECTION_TEST_RUN,
    MESSAGE_TYPES.PERMISSIONS_STATUS,
    MESSAGE_TYPES.PERMISSIONS_REQUEST,
    MESSAGE_TYPES.PERMISSIONS_REVOKE,
  ]),
});

const SITE_FORBIDDEN_FIELDS = new Set([
  'provider',
  'providerId',
  'model',
  'baseUrl',
  'apiBase',
  'endpoint',
  'customEndpoint',
  'host',
  'origin',
  'url',
  'apiKey',
  'key',
  'secret',
  'token',
  'password',
  'authorization',
]);

export function resolveLimits(overrides = {}) {
  if (!isPlainObject(overrides)) {
    throw new TypeError('Protocol limit overrides must be a plain object.');
  }
  for (const key of Object.keys(overrides)) {
    if (!Object.prototype.hasOwnProperty.call(PROTOCOL_LIMITS, key)) {
      throw new TypeError(`Unknown protocol limit: ${key}.`);
    }
    if (!Number.isSafeInteger(overrides[key]) || overrides[key] <= 0) {
      throw new TypeError(`Protocol limit ${key} must be a positive safe integer.`);
    }
  }
  return Object.freeze({ ...PROTOCOL_LIMITS, ...overrides });
}

function assertPatchSize(patch, limits) {
  scanValue(patch, limits);
  let serialized;
  try {
    serialized = JSON.stringify(patch);
  } catch {
    throw new TrustError('INVALID_PAYLOAD', 'Settings payload could not be serialized.');
  }
  if (utf8Bytes(serialized) > limits.maxPatchBytes) {
    throw new TrustError('OVERSIZED_MESSAGE', 'Settings payload exceeds the allowed size.');
  }
}

function validateEmptyOrIds(payload, required, optional) {
  assertExactKeys(payload, required, optional);
  if (optional.includes('providerId') && payload.providerId !== undefined) {
    assertProviderId(payload.providerId);
  }
  if (optional.includes('origin') && payload.origin !== undefined) {
    assertString(payload.origin, 'origin', { maxChars: 512 });
    if (payload.origin.includes('*')) {
      throw new TrustError('FORBIDDEN_FIELD', 'Wildcard origins are not allowed.');
    }
  }
}

function validatePayload(type, payload, limits) {
  assertPlainObject(payload, 'payload');

  switch (type) {
    case MESSAGE_TYPES.LEASE_OPEN: {
      assertExactKeys(payload, ['contentId', 'contentVersion'], [], SITE_FORBIDDEN_FIELDS);
      return {
        contentId: assertString(payload.contentId, 'contentId', {
          maxChars: 128,
          pattern: identifiers.token,
        }),
        contentVersion: assertString(payload.contentVersion, 'contentVersion', {
          maxChars: 128,
          pattern: identifiers.token,
        }),
      };
    }

    case MESSAGE_TYPES.LEASE_CLOSE: {
      assertExactKeys(payload, ['leaseId'], [], SITE_FORBIDDEN_FIELDS);
      return {
        leaseId: assertString(payload.leaseId, 'leaseId', {
          maxChars: 128,
          pattern: identifiers.token,
        }),
      };
    }

    case MESSAGE_TYPES.TRANSLATION_SUBMIT: {
      assertExactKeys(
        payload,
        ['leaseId', 'contentId', 'contentVersion', 'text'],
        [],
        SITE_FORBIDDEN_FIELDS,
      );
      return {
        leaseId: assertString(payload.leaseId, 'leaseId', {
          maxChars: 128,
          pattern: identifiers.token,
        }),
        contentId: assertString(payload.contentId, 'contentId', {
          maxChars: 128,
          pattern: identifiers.token,
        }),
        contentVersion: assertString(payload.contentVersion, 'contentVersion', {
          maxChars: 128,
          pattern: identifiers.token,
        }),
        text: assertText(payload.text, 'text', limits),
      };
    }

    case MESSAGE_TYPES.TRANSLATION_CANCEL: {
      assertExactKeys(payload, ['leaseId', 'requestId'], [], SITE_FORBIDDEN_FIELDS);
      return {
        leaseId: assertString(payload.leaseId, 'leaseId', {
          maxChars: 128,
          pattern: identifiers.token,
        }),
        requestId: assertString(payload.requestId, 'requestId', {
          maxChars: 128,
          pattern: identifiers.token,
        }),
      };
    }

    case MESSAGE_TYPES.SETTINGS_READ_PUBLIC: {
      assertExactKeys(payload, ['leaseId'], [], SITE_FORBIDDEN_FIELDS);
      return {
        leaseId: assertString(payload.leaseId, 'leaseId', {
          maxChars: 128,
          pattern: identifiers.token,
        }),
      };
    }

    case MESSAGE_TYPES.SETTINGS_GET: {
      validateEmptyOrIds(payload, [], []);
      return {};
    }

    case MESSAGE_TYPES.SETTINGS_COMMIT: {
      assertExactKeys(payload, ['patch'], ['baseVersion']);
      if (!isPlainObject(payload.patch)) {
        throw new TrustError('INVALID_PAYLOAD', 'Settings patch must be a plain object.');
      }
      const patchKeys = Object.keys(payload.patch);
      if (patchKeys.length > limits.maxPatchKeys) {
        throw new TrustError('INVALID_PAYLOAD', 'Settings patch has too many fields.');
      }
      for (const key of patchKeys) {
        assertSettingKey(key);
      }
      assertNoForbiddenSettingFields(payload.patch);
      assertPatchSize(payload.patch, limits);
      const result = { patch: cloneJson(payload.patch) };
      if (payload.baseVersion !== undefined) {
        if (!Number.isSafeInteger(payload.baseVersion) || payload.baseVersion < 0) {
          throw new TrustError('INVALID_PAYLOAD', 'baseVersion must be a non-negative integer.');
        }
        result.baseVersion = payload.baseVersion;
      }
      return result;
    }

    case MESSAGE_TYPES.SECRETS_STATUS: {
      validateEmptyOrIds(payload, ['providerId'], []);
      return { providerId: assertProviderId(payload.providerId) };
    }

    case MESSAGE_TYPES.SECRETS_SET: {
      assertExactKeys(payload, ['providerId', 'value']);
      const providerId = assertProviderId(payload.providerId);
      assertString(payload.value, 'secret', {
        maxChars: limits.maxSecretChars,
        maxBytes: limits.maxSecretBytes,
        sizeCode: 'OVERSIZED_MESSAGE',
      });
      if (/\s/.test(payload.value)) {
        throw new TrustError('INVALID_PAYLOAD', 'Secret cannot contain whitespace.');
      }
      return { providerId, value: payload.value };
    }

    case MESSAGE_TYPES.SECRETS_CLEAR: {
      validateEmptyOrIds(payload, ['providerId'], []);
      return { providerId: assertProviderId(payload.providerId) };
    }

    case MESSAGE_TYPES.CONNECTION_TEST_RUN: {
      assertExactKeys(payload, ['providerId'], ['model', 'baseUrl', 'sample']);
      const result = { providerId: assertProviderId(payload.providerId) };
      if (payload.model !== undefined) {
        result.model = assertModelName(payload.model);
      }
      if (payload.baseUrl !== undefined) {
        result.baseUrl = assertHttpsUrl(payload.baseUrl, 'baseUrl');
      }
      if (payload.sample !== undefined) {
        result.sample = assertText(payload.sample, 'sample', limits);
      }
      return result;
    }

    case MESSAGE_TYPES.PERMISSIONS_STATUS: {
      validateEmptyOrIds(payload, [], ['origin']);
      const result = {};
      if (payload.origin !== undefined) result.origin = payload.origin;
      return result;
    }

    case MESSAGE_TYPES.PERMISSIONS_REQUEST:
    case MESSAGE_TYPES.PERMISSIONS_REVOKE: {
      validateEmptyOrIds(payload, ['origin'], []);
      return { origin: payload.origin };
    }

    default:
      throw new TrustError('UNKNOWN_TYPE', 'Unknown message type.');
  }
}

export function assertRoleCapability(role, type) {
  const capabilities = ROLE_CAPABILITIES[role];
  if (!Array.isArray(capabilities) || !capabilities.includes(type)) {
    throw new TrustError('FORBIDDEN_OPERATION', 'This sender role cannot perform the requested operation.');
  }
}

export function buildEnvelope(type, payload, options = {}) {
  const limits = resolveLimits(options.limits ?? {});
  if (!TYPE_VALUES.has(type)) {
    throw new TrustError('UNKNOWN_TYPE', 'Unknown message type.');
  }
  if (typeof options.id !== 'string' || !identifiers.token.test(options.id)) {
    throw new TrustError('INVALID_PAYLOAD', 'Message id is invalid.');
  }
  if (!Number.isSafeInteger(options.now) || options.now < 0) {
    throw new TrustError('INVALID_PAYLOAD', 'Message timestamp is invalid.');
  }
  const validatedPayload = validatePayload(type, payload, limits);
  const envelope = {
    v: PROTOCOL_VERSION,
    type,
    id: options.id,
    sentAt: options.now,
    payload: validatedPayload,
  };
  measureSerializedBytes(envelope, limits);
  return deepFreeze(envelope);
}

export function validateEnvelope(input, options = {}) {
  const limits = resolveLimits(options.limits ?? {});
  let parsed = input;

  if (typeof input === 'string') {
    if (utf8Bytes(input) > limits.maxEnvelopeBytes) {
      throw new TrustError('OVERSIZED_MESSAGE', 'The message exceeds the allowed size.');
    }
    try {
      parsed = JSON.parse(input);
    } catch {
      throw new TrustError('INVALID_PAYLOAD', 'Message encoding is invalid.');
    }
  }

  if (!isPlainObject(parsed)) {
    throw new TrustError('INVALID_PAYLOAD', 'Message must be a plain object.');
  }

  measureSerializedBytes(parsed, limits);
  assertExactKeys(parsed, ['v', 'type', 'id', 'sentAt', 'payload']);

  if (parsed.v !== PROTOCOL_VERSION) {
    throw new TrustError('UNSUPPORTED_VERSION', 'Unsupported protocol version.');
  }
  if (typeof parsed.type !== 'string' || !TYPE_VALUES.has(parsed.type)) {
    throw new TrustError('UNKNOWN_TYPE', 'Unknown message type.');
  }
  if (typeof parsed.id !== 'string' || !identifiers.token.test(parsed.id)) {
    throw new TrustError('INVALID_PAYLOAD', 'Message id is invalid.');
  }
  if (!Number.isSafeInteger(parsed.sentAt) || parsed.sentAt < 0) {
    throw new TrustError('INVALID_PAYLOAD', 'Message timestamp is invalid.');
  }

  if (options.now !== undefined) {
    if (typeof options.now !== 'number' || !Number.isFinite(options.now)) {
      throw new TypeError('Validation clock must be a finite number.');
    }
    const maxAgeMs = options.maxAgeMs ?? limits.maxMessageAgeMs;
    const maxFutureSkewMs = options.maxFutureSkewMs ?? limits.maxFutureSkewMs;
    if (options.now - parsed.sentAt > maxAgeMs) {
      throw new TrustError('MESSAGE_EXPIRED', 'The message is too old.');
    }
    if (parsed.sentAt - options.now > maxFutureSkewMs) {
      throw new TrustError('INVALID_PAYLOAD', 'Message timestamp is in the future.');
    }
  }

  const payload = validatePayload(parsed.type, parsed.payload, limits);
  return deepFreeze({
    v: PROTOCOL_VERSION,
    type: parsed.type,
    id: parsed.id,
    sentAt: parsed.sentAt,
    payload,
  });
}

export function createErrorResponse(error, options = {}) {
  const redact = typeof options.redact === 'function' ? options.redact : (value) => value;
  const id =
    typeof options.id === 'string' && identifiers.token.test(options.id) ? options.id : null;

  if (error instanceof TrustError && /^[A-Z][A-Z0-9_]{2,63}$/.test(error.code)) {
    const scrubbed = String(redact(error.message)).slice(0, 200);
    return {
      ok: false,
      id,
      error: {
        code: error.code,
        message: scrubbed.length > 0 ? scrubbed : 'Request rejected.',
      },
    };
  }

  return {
    ok: false,
    id,
    error: {
      code: 'INTERNAL_ERROR',
      message: 'Request failed.',
    },
  };
}
