import { MAX_TRANSLATION_SEGMENT_CHARS } from "../../contracts/index.js";
import { ProviderInvocationError } from "./types.js";
import type {
  ProviderAdapter,
  ProviderAuthPlacement,
  ProviderHost,
  ProviderProtocol,
  ProviderRequest,
  ProviderRequestTemplate,
} from "./types.js";

/** Upper bound for raw provider response bodies before JSON parsing (allows 6x escaping + wrapper overhead). */
export const MAX_PROVIDER_RESPONSE_BODY_CHARS =
  MAX_TRANSLATION_SEGMENT_CHARS * 8;

const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;
const HOST_PATTERN = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/iu;
const SECRET_QUERY_PARAMETERS = new Set([
  "api_key",
  "apikey",
  "access_token",
  "authorization",
  "key",
  "secret",
  "token",
]);
const AUTH_LIKE_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
]);
const RESERVED_HEADER_NAMES = new Set([
  "host",
  "content-length",
  "connection",
  "transfer-encoding",
  "upgrade",
]);

const configurationError = (
  code: string,
  messageKey: string,
): ProviderInvocationError =>
  new ProviderInvocationError("configuration", code, messageKey);

const containsControlCharacter = (value: string): boolean => {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
};

export const defaultPortForProtocol = (protocol: ProviderProtocol): number =>
  protocol === "https:" ? 443 : 80;

export const normalizeProviderHost = (input: ProviderHost): ProviderHost => {
  if (input.protocol !== "https:" && input.protocol !== "http:") {
    throw new TypeError(
      "Provider host protocol must be either https: or http:.",
    );
  }

  const host = input.host.trim().toLowerCase();
  if (
    host.length === 0 ||
    host.includes("/") ||
    host.includes("@") ||
    (host.includes(":") && !host.startsWith("[")) ||
    (!HOST_PATTERN.test(host) && !host.startsWith("["))
  ) {
    throw new TypeError(
      "Provider host must be a concrete hostname without credentials, path, or wildcard.",
    );
  }

  const port = input.port;
  if (
    port !== undefined &&
    (!Number.isSafeInteger(port) || port < 1 || port > 65_535)
  ) {
    throw new TypeError("Provider host port must be an integer between 1 and 65535.");
  }

  const probe = new URL(
    `${input.protocol}//${host}${port === undefined ? "" : `:${port}`}`,
  );
  if (
    probe.hostname.toLowerCase() !== host ||
    probe.username.length > 0 ||
    probe.password.length > 0 ||
    probe.pathname !== "/" ||
    probe.search.length > 0 ||
    probe.hash.length > 0
  ) {
    throw new TypeError(
      "Provider host must parse to an exact origin without credentials or path.",
    );
  }

  return port === undefined
    ? { protocol: input.protocol, host }
    : { protocol: input.protocol, host, port };
};

const normalizeHeaderName = (name: string): string => name.toLowerCase();

export const validateAuthHeaderName = (name: string): void => {
  if (!HEADER_NAME_PATTERN.test(name)) {
    throw new TypeError("Auth header name is not a valid HTTP header token.");
  }
  const normalized = normalizeHeaderName(name);
  if (RESERVED_HEADER_NAMES.has(normalized)) {
    throw new TypeError("Auth header name must not be a reserved transport header.");
  }
};

const assertHeaderMap = (
  headers: Readonly<Record<string, string>>,
): void => {
  for (const [name, value] of Object.entries(headers)) {
    if (!HEADER_NAME_PATTERN.test(name)) {
      throw configurationError(
        "INVALID_REQUEST_HEADER",
        "translation.error.configuration",
      );
    }
    if (RESERVED_HEADER_NAMES.has(normalizeHeaderName(name))) {
      throw configurationError(
        "RESERVED_REQUEST_HEADER",
        "translation.error.configuration",
      );
    }
    if (
      typeof value !== "string" ||
      containsControlCharacter(value)
    ) {
      throw configurationError(
        "INVALID_REQUEST_HEADER",
        "translation.error.configuration",
      );
    }
  }
};

const assertNoSecretQueryParameters = (url: URL): void => {
  for (const name of url.searchParams.keys()) {
    if (SECRET_QUERY_PARAMETERS.has(name.toLowerCase())) {
      throw configurationError(
        "URL_SECRET_FORBIDDEN",
        "translation.error.configuration",
      );
    }
  }
};

export const matchDeclaredHost = (
  url: URL,
  hosts: readonly ProviderHost[],
): ProviderHost | null => {
  if (url.username.length > 0 || url.password.length > 0) {
    return null;
  }
  const protocol = url.protocol;
  if (protocol !== "https:" && protocol !== "http:") {
    return null;
  }
  const effectivePort =
    url.port.length > 0
      ? Number(url.port)
      : defaultPortForProtocol(protocol);
  const hostname = url.hostname.toLowerCase();

  return (
    hosts.find((declared) => {
      const declaredPort =
        declared.port ?? defaultPortForProtocol(declared.protocol);
      return (
        declared.protocol === protocol &&
        declared.host === hostname &&
        declaredPort === effectivePort
      );
    }) ?? null
  );
};

export const assertRequestTemplateAllowed = (
  adapter: ProviderAdapter,
  template: ProviderRequestTemplate,
): URL => {
  let url: URL;
  try {
    url = new URL(template.url);
  } catch {
    throw configurationError(
      "INVALID_REQUEST_URL",
      "translation.error.configuration",
    );
  }

  if (url.username.length > 0 || url.password.length > 0) {
    throw configurationError(
      "URL_CREDENTIALS_FORBIDDEN",
      "translation.error.configuration",
    );
  }
  if (matchDeclaredHost(url, adapter.hosts) === null) {
    throw configurationError(
      "HOST_NOT_ALLOWED",
      "translation.error.configuration",
    );
  }
  assertNoSecretQueryParameters(url);
  assertHeaderMap(template.headers);

  if (
    (template.method === "GET" || template.method === "DELETE") &&
    template.body !== null
  ) {
    throw configurationError(
      "METHOD_BODY_FORBIDDEN",
      "translation.error.configuration",
    );
  }

  return url;
};

const assertCredentialUsable = (credential: string): void => {
  if (
    credential.length === 0 ||
    containsControlCharacter(credential)
  ) {
    throw configurationError(
      "INVALID_CREDENTIAL",
      "translation.error.authentication",
    );
  }
};

const assertTemplateHasNoUnexpectedAuthHeader = (
  headers: Readonly<Record<string, string>>,
  placement: ProviderAuthPlacement,
): void => {
  const targetHeader =
    placement.kind === "none" ? null : normalizeHeaderName(placement.headerName);

  for (const name of Object.keys(headers)) {
    const normalized = normalizeHeaderName(name);
    if (AUTH_LIKE_HEADERS.has(normalized) && normalized !== targetHeader) {
      throw configurationError(
        "AUTH_HEADER_NOT_ALLOWED",
        "translation.error.configuration",
      );
    }
  }
};

export const attachProviderAuth = (
  adapter: ProviderAdapter,
  template: ProviderRequestTemplate,
  credential: string | null,
): ProviderRequest => {
  assertRequestTemplateAllowed(adapter, template);
  assertTemplateHasNoUnexpectedAuthHeader(template.headers, adapter.auth);

  const headers: Record<string, string> = {};
  const placement = adapter.auth;

  if (placement.kind === "none") {
    for (const [name, value] of Object.entries(template.headers)) {
      if (!AUTH_LIKE_HEADERS.has(normalizeHeaderName(name))) {
        headers[name] = value;
      }
    }
    return {
      url: template.url,
      method: template.method,
      headers,
      body: template.body,
    };
  }

  validateAuthHeaderName(placement.headerName);
  if (credential === null) {
    throw configurationError(
      "MISSING_CREDENTIAL",
      "translation.error.missingCredential",
    );
  }
  assertCredentialUsable(credential);

  const targetName = normalizeHeaderName(placement.headerName);
  let canonicalName = placement.headerName;
  for (const [name, value] of Object.entries(template.headers)) {
    if (normalizeHeaderName(name) === targetName) {
      canonicalName = name;
      continue;
    }
    headers[name] = value;
  }

  headers[canonicalName] =
    placement.kind === "bearer" ? `Bearer ${credential}` : credential;

  return {
    url: template.url,
    method: template.method,
    headers,
    body: template.body,
  };
};
