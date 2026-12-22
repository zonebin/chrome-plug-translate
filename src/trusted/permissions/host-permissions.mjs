import { TrustError } from '../security/errors.mjs';
import { isPlainObject } from '../security/validation.mjs';

const LOCALHOST_NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
const STORAGE_KEY = ['trusted', 'permissions', 'v1'].join('.');
const VALID_DECISIONS = new Set(['granted', 'denied', 'revoked']);
const DEFAULT_MAX_RETRIES = 8;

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

function normalizeRemovedPattern(pattern, allowInsecureLocalhost) {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > 512) {
    return null;
  }
  if (/\s/.test(pattern)) {
    return null;
  }
  const candidate = pattern.endsWith('/*') ? pattern.slice(0, -2) : pattern;
  try {
    return normalizeOrigin(candidate, allowInsecureLocalhost);
  } catch {
    return null;
  }
}

function parsePersistedStates(raw, allowInsecureLocalhost) {
  if (raw === null || raw === undefined) {
    return { raw: null, states: {} };
  }
  if (typeof raw !== 'string') {
    return { raw, states: {} };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { raw, states: {} };
  }
  if (!isPlainObject(parsed) || parsed.v !== 1 || !isPlainObject(parsed.states)) {
    return { raw, states: {} };
  }
  const result = {};
  for (const [origin, entry] of Object.entries(parsed.states)) {
    if (!isPlainObject(entry) || !VALID_DECISIONS.has(entry.decision)) {
      continue;
    }
    let normalized;
    try {
      normalized = normalizeOrigin(origin, allowInsecureLocalhost);
    } catch {
      continue;
    }
    const reason =
      entry.reason === null || typeof entry.reason === 'string'
        ? entry.reason
        : null;
    const updatedAt =
      Number.isSafeInteger(entry.updatedAt) && entry.updatedAt >= 0
        ? entry.updatedAt
        : 0;
    result[normalized.origin] = {
      decision: entry.decision,
      reason,
      updatedAt,
    };
  }
  return { raw, states: result };
}

export function createHostPermissionRegistry(options = {}) {
  const {
    permissions,
    kv = undefined,
    fixedHosts = [],
    allowInsecureLocalhost = false,
    clock = { now: () => Date.now() },
    maxRetries = DEFAULT_MAX_RETRIES,
  } = options;

  if (
    !permissions ||
    typeof permissions.contains !== 'function' ||
    typeof permissions.request !== 'function' ||
    typeof permissions.remove !== 'function'
  ) {
    throw new TypeError('Host permission registry requires a permissions adapter.');
  }
  if (
    kv !== undefined &&
    (!kv || typeof kv.getRaw !== 'function' || typeof kv.compareAndSet !== 'function')
  ) {
    throw new TypeError('Host permission registry kv must be a compare-and-set KV adapter.');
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
  if (!Number.isSafeInteger(maxRetries) || maxRetries <= 0) {
    throw new RangeError('maxRetries must be a positive safe integer.');
  }

  const fixed = new Map();
  for (const host of fixedHosts) {
    const normalized = normalizeOrigin(host, allowInsecureLocalhost);
    fixed.set(normalized.origin, normalized.pattern);
  }

  const states = new Map();
  const queues = new Map();
  let persistQueue = Promise.resolve();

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

  function enqueuePersist(task) {
    const run = persistQueue.then(task, task);
    persistQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function hydrateFromKv() {
    if (kv === undefined) return;
    let raw;
    try {
      raw = await kv.getRaw(STORAGE_KEY);
    } catch {
      return;
    }
    const persisted = parsePersistedStates(raw, allowInsecureLocalhost).states;
    for (const [origin, entry] of Object.entries(persisted)) {
      if (fixed.has(origin)) continue;
      if (!states.has(origin)) {
        states.set(origin, entry);
      }
    }
  }

  async function recordState(origin, patch) {
    const now = clock.now();
    const previous = states.get(origin) ?? {};
    const nextEntry = {
      ...previous,
      ...patch,
      updatedAt: Number.isSafeInteger(now) && now >= 0 ? now : (previous.updatedAt ?? 0),
    };
    states.set(origin, nextEntry);
    if (kv === undefined) return;

    await enqueuePersist(async () => {
      for (let attempt = 0; attempt < maxRetries; attempt += 1) {
        const raw = await kv.getRaw(STORAGE_KEY);
        const current = parsePersistedStates(raw, allowInsecureLocalhost);
        const merged = { ...current.states, [origin]: nextEntry };
        const nextRaw = JSON.stringify({ v: 1, states: merged });
        const committed = await kv.compareAndSet(STORAGE_KEY, current.raw, nextRaw);
        if (committed) return;
      }
    });
  }

  async function recordStatesBatch(entries) {
    if (entries.length === 0) return;
    const now = clock.now();
    const updated = {};
    for (const [origin, patch] of entries) {
      const previous = states.get(origin) ?? {};
      const nextEntry = {
        ...previous,
        ...patch,
        updatedAt: Number.isSafeInteger(now) && now >= 0 ? now : (previous.updatedAt ?? 0),
      };
      states.set(origin, nextEntry);
      updated[origin] = nextEntry;
    }
    if (kv === undefined) return;

    await enqueuePersist(async () => {
      for (let attempt = 0; attempt < maxRetries; attempt += 1) {
        const raw = await kv.getRaw(STORAGE_KEY);
        const current = parsePersistedStates(raw, allowInsecureLocalhost);
        const merged = { ...current.states, ...updated };
        const nextRaw = JSON.stringify({ v: 1, states: merged });
        const committed = await kv.compareAndSet(STORAGE_KEY, current.raw, nextRaw);
        if (committed) return;
      }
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
    await hydrateFromKv();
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
        await recordState(normalized.origin, { decision: 'granted', reason: null });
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
        await recordState(normalized.origin, { decision: 'denied', reason: 'request_failed' });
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
        await recordState(normalized.origin, { decision: 'granted', reason: null });
        return {
          origin: normalized.origin,
          pattern: normalized.pattern,
          fixed: false,
          granted: true,
          alreadyGranted: false,
        };
      }

      const reason = allowed ? 'not_granted' : 'user_denied';
      await recordState(normalized.origin, { decision: 'denied', reason });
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
        await recordState(normalized.origin, { decision: 'revoked', reason: null });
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

      await recordState(normalized.origin, { decision: 'revoked', reason: null });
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
      await hydrateFromKv();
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
      await hydrateFromKv();
      const revokedOrigins = new Set();
      for (const rawPattern of patterns) {
        const normalized = normalizeRemovedPattern(rawPattern, allowInsecureLocalhost);
        if (normalized === null || fixed.has(normalized.origin)) continue;
        revokedOrigins.add(normalized.origin);
      }
      const entries = [...revokedOrigins].map((origin) => [
        origin,
        { decision: 'revoked', reason: null },
      ]);
      await recordStatesBatch(entries);
      return entries.length;
    },
  });
}
