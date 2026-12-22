import { TrustError } from './errors.mjs';

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SETTING_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

const SECRET_KEY_NAMES = new Set([
  'apikey',
  'key',
  'secret',
  'secrets',
  'token',
  'accesstoken',
  'refreshtoken',
  'authtoken',
  'authorization',
  'password',
  'passwd',
  'credential',
  'credentials',
]);

const ENDPOINT_KEY_NAMES = new Set([
  'baseurl',
  'apibase',
  'apibaseurl',
  'endpoint',
  'customendpoint',
  'providerendpoint',
  'host',
  'url',
  'origin',
]);

const FORBIDDEN_PATTERN = /apikey|secret|token|password|credential|authorization/;

function normalizeFieldName(name) {
  return name.replace(/[_\-\s]/g, '').toLowerCase();
}

export function isForbiddenSettingKey(name) {
  if (typeof name !== 'string') return true;
  const normalized = normalizeFieldName(name);
  return (
    SECRET_KEY_NAMES.has(normalized) ||
    ENDPOINT_KEY_NAMES.has(normalized) ||
    FORBIDDEN_PATTERN.test(normalized)
  );
}

export function isSecretFieldKey(name) {
  if (typeof name !== 'string') return true;
  const normalized = normalizeFieldName(name);
  return SECRET_KEY_NAMES.has(normalized) || FORBIDDEN_PATTERN.test(normalized);
}

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function utf8Bytes(value) {
  return new TextEncoder().encode(String(value)).byteLength;
}

export function scanValue(value, limits) {
  const stack = [{ value, depth: 0 }];
  const seen = new WeakSet();
  let nodes = 0;

  while (stack.length > 0) {
    const current = stack.pop();
    const node = current.value;
    nodes += 1;
    if (nodes > limits.maxNodes) {
      throw new TrustError('INVALID_PAYLOAD', 'Message structure is too complex.');
    }
    if (current.depth > limits.maxDepth) {
      throw new TrustError('INVALID_PAYLOAD', 'Message structure is too deep.');
    }

    if (node === null || typeof node === 'boolean') continue;

    if (typeof node === 'number') {
      if (!Number.isFinite(node)) {
        throw new TrustError('INVALID_PAYLOAD', 'Non-finite numbers are not allowed.');
      }
      continue;
    }

    if (typeof node === 'string') {
      if (node.length > limits.maxStringChars) {
        throw new TrustError('INVALID_PAYLOAD', 'A string field is too long.');
      }
      if (node.includes('\u0000')) {
        throw new TrustError('INVALID_PAYLOAD', 'Null bytes are not allowed.');
      }
      continue;
    }

    if (typeof node !== 'object') {
      throw new TrustError('INVALID_PAYLOAD', 'Unsupported value type.');
    }

    if (seen.has(node)) {
      throw new TrustError('INVALID_PAYLOAD', 'Repeated object references are not allowed.');
    }
    seen.add(node);

    if (Array.isArray(node)) {
      if (node.length > limits.maxArrayLength) {
        throw new TrustError('INVALID_PAYLOAD', 'An array field is too long.');
      }
      for (let index = node.length - 1; index >= 0; index -= 1) {
        stack.push({ value: node[index], depth: current.depth + 1 });
      }
      continue;
    }

    if (!isPlainObject(node)) {
      throw new TrustError('INVALID_PAYLOAD', 'Only plain objects are allowed.');
    }

    const keys = Object.keys(node);
    if (keys.length > limits.maxKeys) {
      throw new TrustError('INVALID_PAYLOAD', 'An object has too many fields.');
    }
    for (let index = keys.length - 1; index >= 0; index -= 1) {
      const key = keys[index];
      if (DANGEROUS_KEYS.has(key)) {
        throw new TrustError('FORBIDDEN_FIELD', 'A forbidden field name was supplied.');
      }
      if (key.length > 128) {
        throw new TrustError('INVALID_PAYLOAD', 'A field name is too long.');
      }
      stack.push({ value: node[key], depth: current.depth + 1 });
    }
  }
}

export function measureSerializedBytes(value, limits) {
  scanValue(value, limits);
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new TrustError('INVALID_PAYLOAD', 'The message could not be serialized.');
  }
  if (typeof serialized !== 'string') {
    throw new TrustError('INVALID_PAYLOAD', 'The message could not be serialized.');
  }
  const bytes = utf8Bytes(serialized);
  if (bytes > limits.maxEnvelopeBytes) {
    throw new TrustError('OVERSIZED_MESSAGE', 'The message exceeds the allowed size.');
  }
  return { serialized, bytes };
}

export function assertPlainObject(value, name = 'value') {
  if (!isPlainObject(value)) {
    throw new TrustError('INVALID_PAYLOAD', `${name} must be a plain object.`);
  }
}

export function assertExactKeys(object, required, optional = [], forbidden = new Set()) {
  assertPlainObject(object, 'payload');
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(object, key)) {
      throw new TrustError('INVALID_PAYLOAD', `Missing required field: ${key}.`);
    }
  }
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(object)) {
    if (DANGEROUS_KEYS.has(key)) {
      throw new TrustError('FORBIDDEN_FIELD', 'A forbidden field name was supplied.');
    }
    if (forbidden.has(key)) {
      throw new TrustError('FORBIDDEN_FIELD', 'A forbidden field was supplied.');
    }
    if (!allowed.has(key)) {
      if (isForbiddenSettingKey(key)) {
        throw new TrustError('FORBIDDEN_FIELD', 'A forbidden field was supplied.');
      }
      throw new TrustError('UNEXPECTED_FIELD', 'An unexpected field was supplied.');
    }
  }
}

export function assertString(value, name, options = {}) {
  if (typeof value !== 'string') {
    throw new TrustError('INVALID_PAYLOAD', `${name} must be a string.`);
  }
  const min = options.min ?? 1;
  const maxChars = options.maxChars ?? 512;
  if (value.length < min) {
    throw new TrustError('INVALID_PAYLOAD', `${name} is too short.`);
  }
  if (value.length > maxChars) {
    throw new TrustError(options.sizeCode ?? 'INVALID_PAYLOAD', `${name} is too long.`);
  }
  if (options.maxBytes !== undefined && utf8Bytes(value) > options.maxBytes) {
    throw new TrustError(options.sizeCode ?? 'INVALID_PAYLOAD', `${name} is too large.`);
  }
  if (CONTROL_CHARS.test(value)) {
    throw new TrustError('INVALID_PAYLOAD', `${name} contains forbidden control characters.`);
  }
  if (options.pattern && !options.pattern.test(value)) {
    throw new TrustError('INVALID_PAYLOAD', `${name} has an invalid format.`);
  }
  return value;
}

export function assertToken(value, name = 'identifier') {
  return assertString(value, name, { maxChars: 128, pattern: TOKEN_PATTERN });
}

export function assertProviderId(value) {
  return assertString(value, 'providerId', { maxChars: 32, pattern: PROVIDER_ID_PATTERN });
}

export function assertModelName(value) {
  return assertString(value, 'model', { maxChars: 128, pattern: MODEL_PATTERN });
}

export function assertSettingKey(value) {
  return assertString(value, 'setting key', { maxChars: 64, pattern: SETTING_KEY_PATTERN });
}

export function assertFiniteInteger(value, name, options = {}) {
  if (!Number.isSafeInteger(value)) {
    throw new TrustError('INVALID_PAYLOAD', `${name} must be a safe integer.`);
  }
  if (options.min !== undefined && value < options.min) {
    throw new TrustError('INVALID_PAYLOAD', `${name} is below the allowed minimum.`);
  }
  if (options.max !== undefined && value > options.max) {
    throw new TrustError('INVALID_PAYLOAD', `${name} exceeds the allowed maximum.`);
  }
  return value;
}

export function assertPositiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer.`);
  }
  return value;
}

export function assertBoolean(value, name) {
  if (typeof value !== 'boolean') {
    throw new TrustError('INVALID_PAYLOAD', `${name} must be a boolean.`);
  }
  return value;
}

export function assertHttpsUrl(value, name = 'baseUrl') {
  assertString(value, name, { maxChars: 512 });
  if (/\s/.test(value)) {
    throw new TrustError('INVALID_PAYLOAD', `${name} cannot contain whitespace.`);
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new TrustError('INVALID_PAYLOAD', `${name} must be a valid URL.`);
  }
  if (parsed.protocol !== 'https:') {
    throw new TrustError('INVALID_PAYLOAD', `${name} must use HTTPS.`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new TrustError('INVALID_PAYLOAD', `${name} contains forbidden URL parts.`);
  }
  if (value.includes('*')) {
    throw new TrustError('INVALID_PAYLOAD', `${name} cannot contain wildcards.`);
  }
  return value;
}

export function assertText(value, name, limits) {
  assertString(value, name, {
    maxChars: limits.maxTextChars,
    maxBytes: limits.maxTextBytes,
    sizeCode: 'OVERSIZED_TEXT',
  });
  if (value.trim().length === 0) {
    throw new TrustError('INVALID_PAYLOAD', `${name} cannot be empty.`);
  }
  return value;
}

export function assertNoForbiddenSettingFields(value, depth = 0) {
  if (depth > 8) {
    throw new TrustError('INVALID_PAYLOAD', 'Settings are too deeply nested.');
  }
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) assertNoForbiddenSettingFields(item, depth + 1);
    return;
  }
  if (!isPlainObject(value)) {
    throw new TrustError('INVALID_PAYLOAD', 'Settings must contain plain JSON values.');
  }
  for (const [key, item] of Object.entries(value)) {
    if (DANGEROUS_KEYS.has(key) || isForbiddenSettingKey(key)) {
      throw new TrustError('FORBIDDEN_FIELD', 'Sensitive or endpoint fields cannot be stored as public settings.');
    }
    assertNoForbiddenSettingFields(item, depth + 1);
  }
}

export function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

export function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  for (const key of Object.keys(value)) {
    deepFreeze(value[key]);
  }
  return Object.freeze(value);
}

export function deepEqual(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

export const identifiers = Object.freeze({
  token: TOKEN_PATTERN,
  settingKey: SETTING_KEY_PATTERN,
  providerId: PROVIDER_ID_PATTERN,
  model: MODEL_PATTERN,
});
