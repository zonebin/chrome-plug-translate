import { TrustError } from '../security/errors.mjs';
import {
  assertNoForbiddenSettingFields,
  assertPlainObject,
  assertPositiveInteger,
  cloneJson,
  deepEqual,
  deepFreeze,
  isForbiddenSettingKey,
  isPlainObject,
  utf8Bytes,
} from '../security/validation.mjs';

const STORAGE_KEY = ['trusted', 'settings', 'v1'].join('.');
const DEFAULT_MAX_RETRIES = 8;
const DEFAULT_MAX_SETTINGS_BYTES = 16 * 1024;

function emptySnapshot() {
  return { version: 0, updatedAt: 0, settings: {} };
}

function validateSnapshotShape(snapshot) {
  if (
    !isPlainObject(snapshot) ||
    !Number.isSafeInteger(snapshot.version) ||
    snapshot.version < 0 ||
    !Number.isSafeInteger(snapshot.updatedAt) ||
    snapshot.updatedAt < 0 ||
    !isPlainObject(snapshot.settings)
  ) {
    throw new TrustError('SETTINGS_CORRUPT', 'Stored public settings are invalid.');
  }
  assertNoForbiddenSettingFields(snapshot.settings);
  return snapshot;
}

function parseSnapshot(raw) {
  if (raw === null || raw === undefined) {
    return { raw: null, snapshot: emptySnapshot() };
  }
  if (typeof raw !== 'string') {
    throw new TrustError('SETTINGS_CORRUPT', 'Stored public settings are invalid.');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new TrustError('SETTINGS_CORRUPT', 'Stored public settings are invalid.');
  }
  return { raw, snapshot: validateSnapshotShape(parsed) };
}

export function createSettingsStore(options = {}) {
  const {
    kv,
    clock,
    validate = undefined,
    siteVisibleKeys = [],
    maxRetries = DEFAULT_MAX_RETRIES,
    maxSettingsBytes = DEFAULT_MAX_SETTINGS_BYTES,
  } = options;

  if (!kv || typeof kv.getRaw !== 'function' || typeof kv.compareAndSet !== 'function') {
    throw new TypeError('Settings store requires a compare-and-set KV adapter.');
  }
  if (!clock || typeof clock.now !== 'function') {
    throw new TypeError('Settings store requires a clock.');
  }
  assertPositiveInteger(maxRetries, 'maxRetries');
  assertPositiveInteger(maxSettingsBytes, 'maxSettingsBytes');

  if (!Array.isArray(siteVisibleKeys)) {
    throw new TypeError('siteVisibleKeys must be an array.');
  }
  const visibleKeys = new Set();
  for (const key of siteVisibleKeys) {
    if (typeof key !== 'string' || isForbiddenSettingKey(key)) {
      throw new TypeError('siteVisibleKeys cannot include sensitive or endpoint fields.');
    }
    visibleKeys.add(key);
  }

  const listeners = new Set();
  let queue = Promise.resolve();

  async function read() {
    const raw = await kv.getRaw(STORAGE_KEY);
    return parseSnapshot(raw);
  }

  function freezeSnapshot(snapshot) {
    return deepFreeze(cloneJson(snapshot));
  }

  function notify(snapshot) {
    for (const listener of [...listeners]) {
      try {
        listener(snapshot);
      } catch {
        // Listener failures cannot roll back an already committed settings snapshot.
      }
    }
  }

  async function applyCommit(patch, commitOptions) {
    assertPlainObject(patch, 'Settings patch');
    assertNoForbiddenSettingFields(patch);
    const baseVersion = commitOptions.baseVersion;
    if (
      baseVersion !== undefined &&
      (!Number.isSafeInteger(baseVersion) || baseVersion < 0)
    ) {
      throw new TrustError('SETTINGS_INVALID', 'baseVersion must be a non-negative integer.');
    }

    for (let attempt = 0; attempt < maxRetries; attempt += 1) {
      const { raw, snapshot: current } = await read();
      if (baseVersion !== undefined && current.version !== baseVersion) {
        throw new TrustError('SETTINGS_CONFLICT', 'Settings changed since they were loaded.');
      }

      const merged = { ...cloneJson(current.settings), ...cloneJson(patch) };
      let normalized = merged;
      if (validate !== undefined) {
        normalized = validate(cloneJson(merged), {
          current: freezeSnapshot(current),
          patch: cloneJson(patch),
        });
      }
      if (!isPlainObject(normalized)) {
        throw new TrustError('SETTINGS_INVALID', 'Settings validation must return a plain object.');
      }
      assertNoForbiddenSettingFields(normalized);
      const cloned = cloneJson(normalized);

      if (deepEqual(cloned, current.settings)) {
        return freezeSnapshot(current);
      }

      const now = clock.now();
      if (!Number.isSafeInteger(now) || now < 0) {
        throw new TrustError('SETTINGS_INVALID', 'Clock returned an invalid timestamp.');
      }
      const next = {
        version: current.version + 1,
        updatedAt: now,
        settings: cloned,
      };
      const nextRaw = JSON.stringify(next);
      if (utf8Bytes(nextRaw) > maxSettingsBytes) {
        throw new TrustError('OVERSIZED_SETTINGS', 'Settings snapshot exceeds the allowed size.');
      }

      const latest = await read();
      if (latest.raw !== raw) continue;
      const written = await kv.compareAndSet(STORAGE_KEY, raw, nextRaw);
      if (written) {
        const committed = freezeSnapshot(next);
        notify(committed);
        return committed;
      }
      if (baseVersion !== undefined) {
        const afterConflict = await read();
        if (afterConflict.snapshot.version !== baseVersion) {
          throw new TrustError('SETTINGS_CONFLICT', 'Settings changed since they were loaded.');
        }
      }
    }

    throw new TrustError(
      'SETTINGS_COMMIT_FAILED',
      'Settings could not be saved because of concurrent updates.',
    );
  }

  return {
    async getSnapshot() {
      const { snapshot } = await read();
      return freezeSnapshot(snapshot);
    },

    commit(patch, commitOptions = {}) {
      const run = () => applyCommit(patch, commitOptions);
      const result = queue.then(run, run);
      queue = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },

    subscribe(listener) {
      if (typeof listener !== 'function') {
        throw new TypeError('Settings listener must be a function.');
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    projectForSite(snapshot) {
      const validated = validateSnapshotShape(snapshot);
      const projected = {};
      for (const key of Object.keys(validated.settings)) {
        if (visibleKeys.has(key)) {
          projected[key] = cloneJson(validated.settings[key]);
        }
      }
      assertNoForbiddenSettingFields(projected);
      return deepFreeze(cloneJson({
        version: validated.version,
        updatedAt: validated.updatedAt,
        settings: projected,
      }));
    },

    get storageKey() {
      return STORAGE_KEY;
    },
  };
}
