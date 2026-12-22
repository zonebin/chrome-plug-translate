import { TrustError } from '../security/errors.mjs';
import {
  assertPositiveInteger,
  assertProviderId,
  assertString,
  isPlainObject,
  utf8Bytes,
} from '../security/validation.mjs';

const TRUSTED_CONTEXT = Symbol('trusted-extension-context');
const SECRET_PREFIX = ['trusted', 'secrets', 'v1'].join('.');
const DEFAULT_MAX_RETRIES = 8;

export function createTrustedExtensionContext() {
  return Object.freeze({ [TRUSTED_CONTEXT]: true });
}

function isTrustedContext(context) {
  return isPlainObject(context) && context[TRUSTED_CONTEXT] === true;
}

function assertTrustedContext(context) {
  if (!isTrustedContext(context)) {
    throw new TrustError(
      'SECRET_ACCESS_DENIED',
      'Only the trusted extension context can access stored credentials.',
    );
  }
}

function createRedactor() {
  const values = new Set();
  return {
    remember(value) {
      if (typeof value === 'string' && value.length >= 4) {
        values.add(value);
      }
    },
    forget(value) {
      if (typeof value === 'string') {
        values.delete(value);
      }
    },
    scrub(text) {
      let output = String(text);
      for (const value of values) {
        output = output.split(value).join('[REDACTED]');
      }
      output = output.replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]');
      output = output.replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, '[REDACTED]');
      return output;
    },
  };
}

function storageKey(providerId) {
  return `${SECRET_PREFIX}.${providerId}`;
}

function normalizeRaw(raw) {
  return raw === undefined ? null : raw;
}

function parseRecord(raw, providerId, limits) {
  if (raw === null) return null;
  if (typeof raw !== 'string') {
    throw new TrustError('SECRET_STORE_CORRUPT', 'Stored credential record is invalid.');
  }
  let record;
  try {
    record = JSON.parse(raw);
  } catch {
    throw new TrustError('SECRET_STORE_CORRUPT', 'Stored credential record is invalid.');
  }
  const keys = isPlainObject(record) ? Object.keys(record).sort() : [];
  if (
    !isPlainObject(record) ||
    keys.join(',') !== 'providerId,updatedAt,v,value' ||
    record.v !== 1 ||
    record.providerId !== providerId ||
    typeof record.value !== 'string' ||
    record.value.length === 0 ||
    record.value.length > limits.maxSecretChars ||
    utf8Bytes(record.value) > limits.maxSecretBytes ||
    !Number.isSafeInteger(record.updatedAt) ||
    record.updatedAt < 0
  ) {
    throw new TrustError('SECRET_STORE_CORRUPT', 'Stored credential record is invalid.');
  }
  return record;
}

export function createSecretVault(options = {}) {
  const {
    kv,
    clock,
    context,
    maxSecretChars = 4096,
    maxSecretBytes = 4096,
    maxRetries = DEFAULT_MAX_RETRIES,
  } = options;

  if (!kv || typeof kv.getRaw !== 'function' || typeof kv.compareAndSet !== 'function') {
    throw new TypeError('Secret vault requires a compare-and-set KV adapter.');
  }
  if (!clock || typeof clock.now !== 'function') {
    throw new TypeError('Secret vault requires a clock.');
  }
  assertTrustedContext(context);
  assertPositiveInteger(maxSecretChars, 'maxSecretChars');
  assertPositiveInteger(maxSecretBytes, 'maxSecretBytes');
  assertPositiveInteger(maxRetries, 'maxRetries');

  const limits = { maxSecretChars, maxSecretBytes };
  const redactor = createRedactor();

  function validateSecretValue(value) {
    assertString(value, 'secret', {
      maxChars: limits.maxSecretChars,
      maxBytes: limits.maxSecretBytes,
      sizeCode: 'OVERSIZED_MESSAGE',
    });
    if (/\s/.test(value)) {
      throw new TrustError('INVALID_PAYLOAD', 'Secret cannot contain whitespace.');
    }
    return value;
  }

  function statusFromRecord(providerId, record) {
    if (record === null) return { providerId, configured: false };
    return { providerId, configured: true, updatedAt: record.updatedAt };
  }

  return Object.freeze({
    async setSecret(providerId, value, callerContext = context) {
      assertTrustedContext(callerContext);
      const id = assertProviderId(providerId);
      const secret = validateSecretValue(value);
      const key = storageKey(id);

      for (let attempt = 0; attempt < maxRetries; attempt += 1) {
        const raw = normalizeRaw(await kv.getRaw(key));
        let existing = null;
        try {
          existing = parseRecord(raw, id, limits);
        } catch {
          existing = null;
        }
        const now = clock.now();
        if (!Number.isSafeInteger(now) || now < 0) {
          throw new TrustError('SECRET_WRITE_FAILED', 'Credential could not be saved.');
        }
        const record = { v: 1, providerId: id, value: secret, updatedAt: now };
        const serialized = JSON.stringify(record);
        const written = await kv.compareAndSet(key, raw, serialized);
        if (written) {
          if (existing !== null) redactor.forget(existing.value);
          redactor.remember(secret);
          return statusFromRecord(id, record);
        }
      }

      throw new TrustError('SECRET_WRITE_FAILED', 'Credential could not be saved.');
    },

    async clearSecret(providerId, callerContext = context) {
      assertTrustedContext(callerContext);
      const id = assertProviderId(providerId);
      const key = storageKey(id);

      for (let attempt = 0; attempt < maxRetries; attempt += 1) {
        const raw = normalizeRaw(await kv.getRaw(key));
        if (raw === null) {
          return { providerId: id, configured: false, cleared: false };
        }
        let existing = null;
        try {
          existing = parseRecord(raw, id, limits);
        } catch {
          existing = null;
        }
        const removed = await kv.compareAndSet(key, raw, null);
        if (removed) {
          if (existing !== null) redactor.forget(existing.value);
          return { providerId: id, configured: false, cleared: true };
        }
      }

      throw new TrustError('SECRET_WRITE_FAILED', 'Credential could not be cleared.');
    },

    async getStatus(providerId) {
      const id = assertProviderId(providerId);
      const raw = normalizeRaw(await kv.getRaw(storageKey(id)));
      if (raw === null) return { providerId: id, configured: false };
      try {
        const record = parseRecord(raw, id, limits);
        return statusFromRecord(id, record);
      } catch {
        return { providerId: id, configured: false, corrupt: true };
      }
    },

    async readSecret(providerId, callerContext = context) {
      assertTrustedContext(callerContext);
      const id = assertProviderId(providerId);
      const raw = normalizeRaw(await kv.getRaw(storageKey(id)));
      if (raw === null) {
        throw new TrustError('SECRET_NOT_CONFIGURED', 'Credential is not configured.');
      }
      const record = parseRecord(raw, id, limits);
      redactor.remember(record.value);
      return record.value;
    },

    redact(text) {
      return redactor.scrub(text);
    },
  });
}
