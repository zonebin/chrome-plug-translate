import { buildEnvelope } from '../../../src/trusted/security/protocol.mjs';

export const EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop';
export const SITE_ORIGINS = Object.freeze(['https://www.youtube.com', 'https://x.com']);

export function createClock(start = 1_000) {
  let current = start;
  return {
    now() {
      return current;
    },
    advance(ms) {
      current += ms;
      return current;
    },
    set(value) {
      current = value;
      return current;
    },
  };
}

export function createIds() {
  let counter = 0;
  return (prefix = 'id') => `${prefix}-${(counter += 1)}`;
}

export function createSenderPolicy(overrides = {}) {
  return {
    extensionId: EXTENSION_ID,
    extensionPages: ['options.html', 'popup.html'],
    siteOrigins: [...SITE_ORIGINS],
    ...overrides,
  };
}

export function siteSender(overrides = {}) {
  const origin = overrides.origin ?? 'https://www.youtube.com';
  return {
    id: EXTENSION_ID,
    url: overrides.url ?? `${origin}/watch?v=video-a`,
    origin,
    tab: { id: overrides.tabId ?? 7 },
    frameId: overrides.frameId ?? 0,
    documentId: overrides.documentId ?? 'doc-1',
  };
}

export function siteContext(overrides = {}) {
  const sender = siteSender(overrides);
  return {
    role: 'site',
    extensionId: EXTENSION_ID,
    tabId: sender.tab.id,
    documentId: sender.documentId,
    frameId: sender.frameId,
    origin: sender.origin,
    url: sender.url,
    ...overrides,
  };
}

export function extensionSender(page = 'options.html') {
  return {
    id: EXTENSION_ID,
    url: `chrome-extension://${EXTENSION_ID}/${page}`,
    origin: `chrome-extension://${EXTENSION_ID}`,
  };
}

export function makeEnvelope(type, payload, options = {}) {
  return buildEnvelope(type, payload, {
    id: options.id ?? 'req-1',
    now: options.now ?? 1_000,
    limits: options.limits,
  });
}
