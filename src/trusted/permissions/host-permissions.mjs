import { TrustError } from '../security/errors.mjs';
import { isPlainObject } from '../security/validation.mjs';

const LOCALHOST_NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

function normalizeOrigin(input, allowInsecureLocalhost) {
  if (typeof input !== 'string' || input.length === 0 || input.length > 512) {
    throw new TrustError('INVALID_ORIGIN', 'Origin must be a valid URL.');
  }
  if (/\s/.test(input) || input.includes('*')) {
    throw new TrustError('INVALID_ORIGIN', 'Origin cannot contain whitespace or wildcards.');
  }
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new TrustError('INVALID_ORIGIN', 'Origin must be a valid URL.');
  }
  const localhost = LOCALHOST_NAMES.has(url.hostname.toLowerCase());
  if (url.protocol !== 'https:') {
    if (!(allowInsecureLocalhost && url.protocol === 'http:' && localhost)) {
      throw new TrustError('INVALID_ORIGIN', 'Origin must use HTTPS.');
    }
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new TrustError('INVALID_ORIGIN', 'Origin contains forbidden URL parts.');
  }
  if (url.port !== '') {
    throw new TrustError('INVALID_ORIGIN', 'Non-default ports cannot be granted as an exact host.');
  }
  const hostname = url.hostname;
  if (
    hostname.length === 0 ||
    hostname.startsWith('.') ||
    hostname.endsWith('.') ||
    hostname.includes('..')
  ) {
    throw new TrustError('INVALID_ORIGIN', 'Origin hostname is invalid.');
  }
  return Object.freeze({
    origin: url.origin,
    pattern: `${url.protocol}//${hostname}/*`,
    hostname,
    protocol: url.protocol,
  });
}

export function createHostPermissionRegistry(options = {}) {
  const {
    permissions,
    fixedHosts = [],
    allowInsecureLocalhost = false,
    clock = { now: () => Date.now() },
  } = options;

  if (
    !permissions ||
    typeof permissions.contains !== 'function' ||
    typeof permissions.request !== 'function' ||
    typeof permissions.remove !== 'function'
  ) {
    throw new TypeError('Host permission registry requires a permissions adapter.');
  }
  if (typeof allowInsecureLocalhost !== 'boolean') {
    throw new TypeError('allowInsecureLocalhost must be a boolean.');
  }
  if (!Array.isArray(fixedHosts)) {
    throw new TypeError('fixedHosts must be an array.');
  }
  if (!clock || typeof clock.now !== 'function') {
    throw new TypeError('Host permission registry requires a clock.');
  }

  const fixed = new Map();
  for (const host of fixedHosts) {
    const normalized = normalizeOrigin(host, allowInsecureLocalhost);
    fixed.set(normalized.origin, normalized.pattern);
  }

  const states = new Map();
  const queues = new Map();

  function normalize(input) {
    return normalizeOrigin(input, allowInsecureLocalhost);
  }

  async function contains(pattern) {
    try {
      return Boolean(await permissions.contains({ origins: [pattern] }));
    } catch {
      return false;
    }
  }

  function enqueue(origin, task) {
    const previous = queues.get(origin) ?? Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    queues.set(origin, tail);
    tail.then(() => {
      if (queues.get(origin) === tail) queues.delete(origin);
    });
    return run;
  }

  function recordState(origin, patch) {
    const now = clock.now();
    const previous = states.get(origin) ?? {};
    states.set(origin, {
      ...previous,
      ...patch,
      updatedAt: Number.isSafeInteger(now) && now >= 0 ? now : previous.updatedAt,
    });
  }

  async function getStatus(origin) {
    const normalized = normalize(origin);
    if (fixed.has(normalized.origin)) {
      return {
        origin: normalized.origin,
        pattern: normalized.pattern,
        fixed: true,
        granted: true,
        decision: 'fixed',
        reason: null,
      };
    }
    const granted = await contains(normalized.pattern);
    const state = states.get(normalized.origin);
    let decision = 'unknown';
    if (granted) {
      decision = 'granted';
    } else if (state?.decision === 'denied') {
      decision = 'denied';
    } else if (state?.decision === 'revoked' || state?.decision === 'granted') {
      decision = 'revoked';
    }
    return {
      origin: normalized.origin,
      pattern: normalized.pattern,
      fixed: false,
      granted,
      decision,
      reason: state?.reason ?? null,
    };
  }

  async function request(origin, requestOptions = {}) {
    const normalized = normalize(origin);
    if (fixed.has(normalized.origin)) {
      return {
        origin: normalized.origin,
        pattern: normalized.pattern,
        fixed: true,
        granted: true,
        alreadyGranted: true,
      };
    }
    if (!isPlainObject(requestOptions) || requestOptions.userGesture !== true) {
      throw new TrustError(
        'PERMISSION_GESTURE_REQUIRED',
        'A user gesture is required to grant a host permission.',
      );
    }

    return enqueue(normalized.origin, async () => {
      if (await contains(normalized.pattern)) {
        recordState(normalized.origin, { decision: 'granted', reason: null });
        return {
          origin: normalized.origin,
          pattern: normalized.pattern,
          fixed: false,
          granted: true,
          alreadyGranted: true,
        };
      }

      let allowed = false;
      try {
        allowed = Boolean(await permissions.request({ origins: [normalized.pattern] }));
      } catch {
        recordState(normalized.origin, { decision: 'denied', reason: 'request_failed' });
        return {
          origin: normalized.origin,
          pattern: normalized.pattern,
          fixed: false,
          granted: false,
          denied: true,
          reason: 'request_failed',
        };
      }

      const contained = await contains(normalized.pattern);
      if (allowed && contained) {
        recordState(normalized.origin, { decision: 'granted', reason: null });
        return {
          origin: normalized.origin,
          pattern: normalized.pattern,
          fixed: false,
          granted: true,
          alreadyGranted: false,
        };
      }

      const reason = allowed ? 'not_granted' : 'user_denied';
      recordState(normalized.origin, { decision: 'denied', reason });
      return {
        origin: normalized.origin,
        pattern: normalized.pattern,
        fixed: false,
        granted: false,
        denied: true,
        reason,
      };
    });
  }

  async function revoke(origin) {
    const normalized = normalize(origin);
    if (fixed.has(normalized.origin)) {
      throw new TrustError(
        'FIXED_HOST_NOT_REVOCABLE',
        'Fixed provider hosts are managed by the extension manifest.',
      );
    }

    return enqueue(normalized.origin, async () => {
      const granted = await contains(normalized.pattern);
      if (!granted) {
        recordState(normalized.origin, { decision: 'revoked', reason: null });
        return {
          origin: normalized.origin,
          pattern: normalized.pattern,
          granted: false,
          revoked: false,
        };
      }

      try {
        await permissions.remove({ origins: [normalized.pattern] });
      } catch {
        if (await contains(normalized.pattern)) {
          throw new TrustError('PERMISSION_REVOKE_FAILED', 'Host permission could not be revoked.');
        }
      }
      if (await contains(normalized.pattern)) {
        throw new TrustError('PERMISSION_STILL_GRANTED', 'Host permission could not be revoked.');
      }

      recordState(normalized.origin, { decision: 'revoked', reason: null });
      return {
        origin: normalized.origin,
        pattern: normalized.pattern,
        granted: false,
        revoked: true,
      };
    });
  }

  async function isAuthorized(origin) {
    let normalized;
    try {
      normalized = normalize(origin);
    } catch {
      return false;
    }
    if (fixed.has(normalized.origin)) return true;
    return contains(normalized.pattern);
  }

  async function assertAuthorized(origin) {
    const normalized = normalize(origin);
    if (fixed.has(normalized.origin)) return normalized;
    if (!(await contains(normalized.pattern))) {
      throw new TrustError('PERMISSION_DENIED', 'Host permission has not been granted.');
    }
    return normalized;
  }

  return Object.freeze({
    normalizeOrigin(input) {
      return normalize(input).origin;
    },
    get fixedOrigins() {
      return Object.freeze([...fixed.keys()]);
    },
    getStatus,
    async getKnownStatuses() {
      const origins = new Set([...fixed.keys(), ...states.keys()]);
      const results = [];
      for (const origin of origins) {
        results.push(await getStatus(origin));
      }
      return results;
    },
    request,
    revoke,
    isAuthorized,
    assertAuthorized,
    async handlePermissionRemoved(patterns) {
      if (!Array.isArray(patterns)) {
        throw new TypeError('Removed permission patterns must be an array.');
      }
      let changed = 0;
      for (const origin of states.keys()) {
        const pattern = normalize(origin).pattern;
        if (patterns.includes(pattern)) {
          recordState(origin, { decision: 'revoked', reason: null });
          changed += 1;
        }
      }
      return changed;
    },
  });
}
