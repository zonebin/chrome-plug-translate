import { TrustError } from '../security/errors.mjs';
import {
  assertExactKeys,
  assertHttpsUrl,
  assertModelName,
  assertProviderId,
  assertText,
  isPlainObject,
} from '../security/validation.mjs';
import { resolveLimits } from '../security/protocol.mjs';

const SAFE_ERROR_CODES = new Set([
  'AUTH',
  'CONFIG',
  'RATE_LIMIT',
  'NETWORK',
  'TIMEOUT',
  'INVALID_RESPONSE',
  'CANCELLED',
]);

function sanitizeMessage(error, secret, redact) {
  let message = typeof error?.message === 'string' ? error.message : '';
  if (typeof secret === 'string' && secret.length > 0) {
    message = message.split(secret).join('[REDACTED]');
  }
  message = redact(message);
  message = message.slice(0, 200).trim();
  return message.length > 0 ? message : 'Connection test failed.';
}

export function createConnectionTestService(options = {}) {
  const {
    vault,
    probe,
    clock,
    limits: limitOverrides = {},
  } = options;

  if (
    !vault ||
    typeof vault.readSecret !== 'function' ||
    typeof vault.redact !== 'function'
  ) {
    throw new TypeError('Connection test service requires a trusted credential vault.');
  }
  if (typeof probe !== 'function') {
    throw new TypeError('Connection test service requires a probe function.');
  }
  if (!clock || typeof clock.now !== 'function') {
    throw new TypeError('Connection test service requires a clock.');
  }
  const limits = resolveLimits(limitOverrides);

  return {
    async run(payload) {
      if (!isPlainObject(payload)) {
        throw new TrustError('INVALID_PAYLOAD', 'Connection test payload must be a plain object.');
      }
      assertExactKeys(payload, ['providerId'], ['model', 'baseUrl', 'sample']);
      const providerId = assertProviderId(payload.providerId);
      const model = payload.model !== undefined ? assertModelName(payload.model) : undefined;
      const baseUrl = payload.baseUrl !== undefined
        ? assertHttpsUrl(payload.baseUrl, 'baseUrl')
        : undefined;
      const sample = payload.sample !== undefined
        ? assertText(payload.sample, 'sample', limits)
        : undefined;
      const checkedAt = clock.now();
      if (!Number.isSafeInteger(checkedAt) || checkedAt < 0) {
        throw new TrustError('CONFIG', 'Connection test could not run.');
      }

      let secret;
      try {
        secret = await vault.readSecret(providerId);
      } catch (error) {
        if (error instanceof TrustError && error.code === 'SECRET_NOT_CONFIGURED') {
          secret = undefined;
        } else {
          return {
            ok: false,
            providerId,
            checkedAt,
            error: { code: 'CONFIG', message: 'Credential is unavailable.' },
          };
        }
      }

      try {
        await probe({ providerId, secret, model, baseUrl, sample });
        return {
          ok: true,
          providerId,
          checkedAt,
          ...(model !== undefined ? { model } : {}),
        };
      } catch (error) {
        const code =
          typeof error?.code === 'string' && SAFE_ERROR_CODES.has(error.code)
            ? error.code
            : 'UNKNOWN';
        return {
          ok: false,
          providerId,
          checkedAt,
          error: {
            code,
            message:
              code === 'UNKNOWN'
                ? 'Connection test failed.'
                : sanitizeMessage(error, secret, vault.redact),
          },
        };
      }
    },
  };
}
