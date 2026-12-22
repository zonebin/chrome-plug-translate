import { TrustError } from './errors.mjs';
import { isPlainObject } from './validation.mjs';

export const SENDER_ROLES = Object.freeze({
  EXTENSION_PAGE: 'extension_page',
  SITE: 'site',
});

const PAGE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function normalizePolicy(policy) {
  if (!isPlainObject(policy)) {
    throw new TypeError('Sender policy must be a plain object.');
  }
  if (typeof policy.extensionId !== 'string' || policy.extensionId.length === 0) {
    throw new TypeError('Sender policy requires extensionId.');
  }
  if (!Array.isArray(policy.extensionPages) || policy.extensionPages.length === 0) {
    throw new TypeError('Sender policy requires extensionPages.');
  }
  const extensionPages = new Set();
  for (const page of policy.extensionPages) {
    if (typeof page !== 'string' || !PAGE_NAME_PATTERN.test(page) || page.includes('..')) {
      throw new TypeError('Extension page names must be relative paths without traversal.');
    }
    extensionPages.add(page.replace(/^\/+/, ''));
  }
  if (!Array.isArray(policy.siteOrigins) || policy.siteOrigins.length === 0) {
    throw new TypeError('Sender policy requires siteOrigins.');
  }
  const siteOrigins = new Set();
  for (const origin of policy.siteOrigins) {
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      throw new TypeError('Site origins must be valid HTTPS origins.');
    }
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      parsed.origin !== origin
    ) {
      throw new TypeError('Site origins must be canonical HTTPS origins without paths.');
    }
    siteOrigins.add(origin);
  }
  return Object.freeze({
    extensionId: policy.extensionId,
    extensionPages,
    siteOrigins,
    requireTopFrame: policy.requireTopFrame !== false,
  });
}

function parseSenderUrl(sender) {
  if (typeof sender.url !== 'string' || sender.url.length > 4096) {
    throw new TrustError('INVALID_SENDER', 'Sender URL is missing or invalid.');
  }
  let url;
  try {
    url = new URL(sender.url);
  } catch {
    throw new TrustError('INVALID_SENDER', 'Sender URL is missing or invalid.');
  }
  if (url.username || url.password) {
    throw new TrustError('INVALID_SENDER', 'Sender URL cannot contain credentials.');
  }
  const expectedOrigin =
    url.protocol === 'chrome-extension:'
      ? `${url.protocol}//${url.host}`
      : url.origin;
  if (sender.origin !== undefined && sender.origin !== expectedOrigin) {
    throw new TrustError('INVALID_SENDER', 'Sender origin does not match its URL.');
  }
  return url;
}

export function resolveSenderContext(sender, policy) {
  const normalizedPolicy = normalizePolicy(policy);
  if (!isPlainObject(sender)) {
    throw new TrustError('INVALID_SENDER', 'Sender information is missing.');
  }
  if (sender.id !== normalizedPolicy.extensionId) {
    throw new TrustError('INVALID_SENDER', 'Sender does not belong to this extension.');
  }

  const url = parseSenderUrl(sender);

  if (url.protocol === 'chrome-extension:') {
    if (url.host !== normalizedPolicy.extensionId) {
      throw new TrustError('INVALID_SENDER', 'Extension sender does not match this extension.');
    }
    const page = url.pathname.replace(/^\/+/, '');
    if (!normalizedPolicy.extensionPages.has(page)) {
      throw new TrustError('INVALID_SENDER', 'Extension page is not an authorized message source.');
    }
    return Object.freeze({
      role: SENDER_ROLES.EXTENSION_PAGE,
      extensionId: normalizedPolicy.extensionId,
      page,
      origin: `${url.protocol}//${url.host}`,
      url: url.href,
    });
  }

  if (url.protocol !== 'https:') {
    throw new TrustError('INVALID_SENDER', 'Site senders must use HTTPS.');
  }
  if (!normalizedPolicy.siteOrigins.has(url.origin)) {
    throw new TrustError('INVALID_SENDER', 'Site sender is not an allowed site.');
  }
  if (
    !isPlainObject(sender.tab) ||
    !Number.isSafeInteger(sender.tab.id) ||
    sender.tab.id < 0
  ) {
    throw new TrustError('INVALID_SENDER', 'Site sender is missing tab information.');
  }
  if (!Number.isSafeInteger(sender.frameId) || sender.frameId < 0) {
    throw new TrustError('INVALID_SENDER', 'Site sender is missing frame information.');
  }
  if (normalizedPolicy.requireTopFrame && sender.frameId !== 0) {
    throw new TrustError('INVALID_SENDER', 'Site sender is not the top-level document.');
  }
  if (typeof sender.documentId !== 'string' || !TOKEN_PATTERN.test(sender.documentId)) {
    throw new TrustError('INVALID_SENDER', 'Site sender is missing a usable document identity.');
  }

  return Object.freeze({
    role: SENDER_ROLES.SITE,
    extensionId: normalizedPolicy.extensionId,
    tabId: sender.tab.id,
    documentId: sender.documentId,
    frameId: sender.frameId,
    origin: url.origin,
    url: url.href,
  });
}
