import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MESSAGE_TYPES,
  PROTOCOL_LIMITS,
  assertRoleCapability,
  buildEnvelope,
  createErrorResponse,
  resolveLimits,
  validateEnvelope,
} from '../../../src/trusted/security/protocol.mjs';
import {
  resolveSenderContext,
  SENDER_ROLES,
} from '../../../src/trusted/security/sender-context.mjs';
import { TrustError } from '../../../src/trusted/security/errors.mjs';
import {
  EXTENSION_ID,
  createSenderPolicy,
  extensionSender,
  makeEnvelope,
  siteSender,
} from './helpers.mjs';

function expectCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof TrustError, `expected TrustError, got ${error}`);
    assert.equal(error.code, code);
    return true;
  });
}

function rawEnvelope(type, payload, overrides = {}) {
  return {
    v: 1,
    type,
    id: 'req-1',
    sentAt: 1_000,
    payload,
    ...overrides,
  };
}

test('valid envelopes round-trip as objects and JSON strings', () => {
  const envelope = makeEnvelope(MESSAGE_TYPES.LEASE_OPEN, {
    contentId: 'video-a',
    contentVersion: 'v1',
  });
  assert.deepEqual(Object.keys(envelope).sort(), ['id', 'payload', 'sentAt', 'type', 'v']);
  assert.deepEqual(validateEnvelope(envelope, { now: 1_000 }), envelope);
  assert.deepEqual(validateEnvelope(JSON.stringify(envelope), { now: 1_000 }), envelope);
  assert.equal(Object.isFrozen(envelope), true);
  assert.equal(Object.isFrozen(envelope.payload), true);
});

test('envelope version, type, required fields and timestamp are validated', () => {
  const envelope = makeEnvelope(MESSAGE_TYPES.LEASE_OPEN, {
    contentId: 'video-a',
    contentVersion: 'v1',
  });
  expectCode(() => validateEnvelope({ ...envelope, v: 2 }), 'UNSUPPORTED_VERSION');
  const missingVersion = { ...envelope };
  delete missingVersion.v;
  expectCode(() => validateEnvelope(missingVersion), 'INVALID_PAYLOAD');
  expectCode(() => validateEnvelope({ ...envelope, type: 'unknown.type' }), 'UNKNOWN_TYPE');
  expectCode(() => validateEnvelope({ ...envelope, extra: true }), 'UNEXPECTED_FIELD');
  expectCode(() => validateEnvelope({ ...envelope, id: '../bad' }), 'INVALID_PAYLOAD');
  expectCode(() => validateEnvelope({ ...envelope, sentAt: -1 }), 'INVALID_PAYLOAD');
  expectCode(() => validateEnvelope('{not-json'), 'INVALID_PAYLOAD');
  expectCode(() => validateEnvelope({ ...envelope, payload: [] }), 'INVALID_PAYLOAD');
});

test('stale and future-dated envelopes are rejected using the trusted clock', () => {
  const envelope = makeEnvelope(MESSAGE_TYPES.LEASE_OPEN, {
    contentId: 'video-a',
    contentVersion: 'v1',
  });
  expectCode(
    () => validateEnvelope(envelope, { now: 1_000 + PROTOCOL_LIMITS.maxMessageAgeMs + 1 }),
    'MESSAGE_EXPIRED',
  );
  expectCode(
    () => validateEnvelope(envelope, { now: 1_000 - PROTOCOL_LIMITS.maxFutureSkewMs - 1 }),
    'INVALID_PAYLOAD',
  );
  assert.deepEqual(
    validateEnvelope(envelope, { now: 1_000 + PROTOCOL_LIMITS.maxMessageAgeMs }),
    envelope,
  );
  expectCode(
    () => validateEnvelope(envelope, { now: 2_000, maxAgeMs: 500 }),
    'MESSAGE_EXPIRED',
  );
});

test('oversized raw, payload and nested messages are rejected before dispatch', () => {
  const hugeRaw = `"${'x'.repeat(PROTOCOL_LIMITS.maxEnvelopeBytes + 1)}"`;
  expectCode(() => validateEnvelope(hugeRaw), 'OVERSIZED_MESSAGE');

  expectCode(
    () =>
      makeEnvelope(
        MESSAGE_TYPES.TRANSLATION_SUBMIT,
        {
          leaseId: 'lease-1',
          contentId: 'video-a',
          contentVersion: 'v1',
          text: 'x'.repeat(20),
        },
        { limits: { maxTextChars: 10 } },
      ),
    'OVERSIZED_TEXT',
  );

  const deep = { a: { b: { c: { d: { e: { f: { g: 1 } } } } } } };
  expectCode(
    () =>
      validateEnvelope(
        rawEnvelope(MESSAGE_TYPES.SETTINGS_COMMIT, { patch: { ui: deep } }),
        { limits: { maxDepth: 3 } },
      ),
    'INVALID_PAYLOAD',
  );
});

test('dangerous keys, secret fields and provider fields are rejected in untrusted messages', () => {
  const protoPayload = JSON.parse(
    '{"leaseId":"lease-1","contentId":"video-a","contentVersion":"v1","text":"hi","__proto__":{"polluted":true}}',
  );
  expectCode(
    () => validateEnvelope(rawEnvelope(MESSAGE_TYPES.TRANSLATION_SUBMIT, protoPayload)),
    'FORBIDDEN_FIELD',
  );

  const basePayload = {
    leaseId: 'lease-1',
    contentId: 'video-a',
    contentVersion: 'v1',
    text: 'hello',
  };
  for (const injected of [
    { ...basePayload, apiKey: 'fake-key' },
    { ...basePayload, provider: 'deepseek' },
    { ...basePayload, baseUrl: 'https://api.example.com' },
    { ...basePayload, endpoint: 'https://api.example.com' },
    { ...basePayload, model: 'gpt-4o-mini' },
  ]) {
    expectCode(
      () => validateEnvelope(rawEnvelope(MESSAGE_TYPES.TRANSLATION_SUBMIT, injected)),
      'FORBIDDEN_FIELD',
    );
  }
  expectCode(
    () =>
      validateEnvelope(
        rawEnvelope(MESSAGE_TYPES.TRANSLATION_SUBMIT, { ...basePayload, unexpected: 1 }),
      ),
    'UNEXPECTED_FIELD',
  );

  for (const patch of [
    { apiKey: 'fake-key' },
    { baseUrl: 'https://api.example.com' },
    { nested: { token: 'fake-token' } },
  ]) {
    expectCode(
      () => validateEnvelope(rawEnvelope(MESSAGE_TYPES.SETTINGS_COMMIT, { patch })),
      'FORBIDDEN_FIELD',
    );
  }
});

test('text fields reject empty, whitespace-only, control characters and non-strings', () => {
  for (const text of ['', '   ', 'bad\u0000text', 'bad\u0001secret', 42]) {
    expectCode(
      () =>
        validateEnvelope(
          rawEnvelope(MESSAGE_TYPES.TRANSLATION_SUBMIT, {
            leaseId: 'lease-1',
            contentId: 'video-a',
            contentVersion: 'v1',
            text,
          }),
        ),
      'INVALID_PAYLOAD',
    );
  }
  const withNewline = validateEnvelope(
    rawEnvelope(MESSAGE_TYPES.TRANSLATION_SUBMIT, {
      leaseId: 'lease-1',
      contentId: 'video-a',
      contentVersion: 'v1',
      text: 'line one\nline two',
    }),
  );
  assert.equal(withNewline.payload.text, 'line one\nline two');
});

test('sender resolution distinguishes extension pages from site content scripts', () => {
  const policy = createSenderPolicy();
  const site = resolveSenderContext(siteSender(), policy);
  assert.equal(site.role, SENDER_ROLES.SITE);
  assert.equal(site.tabId, 7);
  assert.equal(site.documentId, 'doc-1');
  assert.equal(Object.isFrozen(site), true);

  const extension = resolveSenderContext(extensionSender('options.html'), policy);
  assert.equal(extension.role, SENDER_ROLES.EXTENSION_PAGE);
  assert.equal(extension.page, 'options.html');
  assert.equal('tabId' in extension, false);
});

test('forged and untrusted sender contexts are rejected', () => {
  const policy = createSenderPolicy();
  const reject = (sender) => {
    expectCode(() => resolveSenderContext(sender, policy), 'INVALID_SENDER');
  };
  reject({ ...siteSender(), id: 'wrong-extension' });
  reject({ ...siteSender(), origin: 'https://evil.example', url: 'https://evil.example/page' });
  reject({ ...siteSender(), origin: 'http://www.youtube.com', url: 'http://www.youtube.com/watch' });
  reject({ ...siteSender(), origin: 'https://www.youtube.com.evil.example' });
  reject({
    ...siteSender(),
    origin: 'https://www.youtube.com.evil.example',
    url: 'https://www.youtube.com.evil.example/watch',
  });
  reject({ ...siteSender(), frameId: 1 });
  reject({ ...siteSender(), documentId: '' });
  reject({ ...siteSender(), tab: undefined });
  reject({ ...siteSender(), origin: 'https://x.com' });
  reject({ ...extensionSender('options.html'), origin: 'https://www.youtube.com' });
  reject({ ...extensionSender('options.html'), url: `chrome-extension://${EXTENSION_ID}/evil.html`, origin: `chrome-extension://${EXTENSION_ID}` });
  reject({ ...extensionSender('options.html'), url: 'https://www.youtube.com/options.html', origin: 'https://www.youtube.com' });
  reject(null);
});

test('role capability matrix prevents privilege escalation', () => {
  const site = resolveSenderContext(siteSender(), createSenderPolicy());
  const extension = resolveSenderContext(extensionSender(), createSenderPolicy());

  for (const type of [
    MESSAGE_TYPES.LEASE_OPEN,
    MESSAGE_TYPES.LEASE_CLOSE,
    MESSAGE_TYPES.TRANSLATION_SUBMIT,
    MESSAGE_TYPES.TRANSLATION_CANCEL,
    MESSAGE_TYPES.SETTINGS_READ_PUBLIC,
  ]) {
    assert.doesNotThrow(() => assertRoleCapability(site.role, type));
  }
  for (const type of [
    MESSAGE_TYPES.SETTINGS_COMMIT,
    MESSAGE_TYPES.SECRETS_STATUS,
    MESSAGE_TYPES.SECRETS_SET,
    MESSAGE_TYPES.SECRETS_CLEAR,
    MESSAGE_TYPES.CONNECTION_TEST_RUN,
    MESSAGE_TYPES.PERMISSIONS_REQUEST,
    MESSAGE_TYPES.PERMISSIONS_REVOKE,
  ]) {
    expectCode(() => assertRoleCapability(site.role, type), 'FORBIDDEN_OPERATION');
  }
  for (const type of [
    MESSAGE_TYPES.LEASE_OPEN,
    MESSAGE_TYPES.TRANSLATION_SUBMIT,
    MESSAGE_TYPES.TRANSLATION_CANCEL,
  ]) {
    expectCode(() => assertRoleCapability(extension.role, type), 'FORBIDDEN_OPERATION');
  }
  expectCode(() => assertRoleCapability('page_bridge', MESSAGE_TYPES.LEASE_OPEN), 'FORBIDDEN_OPERATION');
});

test('error responses never expose internal messages or secret material', () => {
  const secret = ['fake', 'sentinel', 'protocol', '0001'].join('-');
  const internal = createErrorResponse(new Error(`boom ${secret} stack trace`));
  assert.deepEqual(internal, {
    ok: false,
    id: null,
    error: { code: 'INTERNAL_ERROR', message: 'Request failed.' },
  });

  const redacted = createErrorResponse(
    new TrustError('AUTH_FAILED', `provider rejected ${secret}`),
    {
      id: 'req-1',
      redact: (value) => value.split(secret).join('[REDACTED]'),
    },
  );
  assert.equal(redacted.id, 'req-1');
  assert.equal(redacted.error.code, 'AUTH_FAILED');
  assert.equal(JSON.stringify(redacted).includes(secret), false);
  assert.equal(JSON.stringify(redacted).includes('[REDACTED]'), true);
});

test('text byte limits count UTF-8 bytes rather than characters', () => {
  const envelope = rawEnvelope(MESSAGE_TYPES.TRANSLATION_SUBMIT, {
    leaseId: 'lease-1',
    contentId: 'video-a',
    contentVersion: 'v1',
    text: '你好',
  });
  expectCode(
    () => validateEnvelope(envelope, { limits: { maxTextBytes: 5 } }),
    'OVERSIZED_TEXT',
  );
  assert.equal(
    validateEnvelope(envelope, { limits: { maxTextBytes: 6 } }).payload.text,
    '你好',
  );
});

test('settings patches reject prototype keys and protocol limits are validated', () => {
  const patch = JSON.parse('{"constructor":"polluted"}');
  expectCode(
    () => validateEnvelope(rawEnvelope(MESSAGE_TYPES.SETTINGS_COMMIT, { patch })),
    'FORBIDDEN_FIELD',
  );
  assert.throws(() => resolveLimits({ unknownLimit: 1 }), TypeError);
  assert.throws(() => resolveLimits({ maxEnvelopeBytes: 0 }), TypeError);
  assert.throws(() => resolveLimits({ maxTextChars: 1.5 }), TypeError);
});
