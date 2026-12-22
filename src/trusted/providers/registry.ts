import { IdentifierSchema, validate } from "../../contracts/index.js";
import {
  attachProviderAuth,
  normalizeProviderHost,
  validateAuthHeaderName,
} from "./request-policy.js";
import type {
  ProviderAdapter,
  ProviderBuildInput,
  ProviderRequest,
} from "./types.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const assertNonEmptyString = (value: unknown, name: string): string => {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`${name} must be a non-empty string.`);
  }
  return value;
};

export const assertValidProviderAdapter = (
  adapter: ProviderAdapter,
): void => {
  if (!isRecord(adapter)) {
    throw new TypeError("Provider adapter must be an object.");
  }

  const idResult = validate(IdentifierSchema, adapter.id);
  if (!idResult.ok) {
    throw new TypeError("Provider id must satisfy the identifier contract.");
  }
  assertNonEmptyString(adapter.displayNameKey, "Provider displayNameKey");

  if (!Array.isArray(adapter.hosts) || adapter.hosts.length === 0) {
    throw new TypeError("Provider must declare at least one request host.");
  }
  const seenHosts = new Set<string>();
  for (const host of adapter.hosts) {
    const normalized = normalizeProviderHost(host);
    const signature = `${normalized.protocol}//${normalized.host}:${
      normalized.port ?? (normalized.protocol === "https:" ? 443 : 80)
    }`;
    if (seenHosts.has(signature)) {
      throw new TypeError("Provider hosts must not contain duplicates.");
    }
    seenHosts.add(signature);
  }

  const auth = adapter.auth;
  if (
    !isRecord(auth) ||
    (auth.kind !== "none" &&
      auth.kind !== "bearer" &&
      auth.kind !== "header")
  ) {
    throw new TypeError("Provider auth placement is invalid.");
  }
  if (auth.kind !== "none") {
    validateAuthHeaderName(
      assertNonEmptyString(auth.headerName, "Provider auth header name"),
    );
  }

  const capabilities = adapter.capabilities;
  if (!isRecord(capabilities)) {
    throw new TypeError("Provider capabilities must be an object.");
  }
  if (
    capabilities.supportedTargetLanguages !== "any" &&
    (!Array.isArray(capabilities.supportedTargetLanguages) ||
      capabilities.supportedTargetLanguages.some(
        (language) => typeof language !== "string" || language.length === 0,
      ))
  ) {
    throw new TypeError(
      "Provider supportedTargetLanguages must be 'any' or a list of tags.",
    );
  }
  if (
    !Number.isSafeInteger(capabilities.maxSegmentCharacters) ||
    capabilities.maxSegmentCharacters < 1
  ) {
    throw new TypeError(
      "Provider maxSegmentCharacters must be a positive safe integer.",
    );
  }
  const promptVersion = validate(
    IdentifierSchema,
    capabilities.promptVersion,
  );
  if (!promptVersion.ok) {
    throw new TypeError(
      "Provider promptVersion must satisfy the identifier contract.",
    );
  }

  if (typeof adapter.buildRequest !== "function") {
    throw new TypeError("Provider buildRequest must be a function.");
  }
  if (typeof adapter.parseResponse !== "function") {
    throw new TypeError("Provider parseResponse must be a function.");
  }
};

export class ProviderRegistry {
  readonly #providers = new Map<string, ProviderAdapter>();

  constructor(adapters: readonly ProviderAdapter[] = []) {
    for (const adapter of adapters) {
      this.register(adapter);
    }
  }

  register(adapter: ProviderAdapter): void {
    assertValidProviderAdapter(adapter);
    if (this.#providers.has(adapter.id)) {
      throw new TypeError(`Provider "${adapter.id}" is already registered.`);
    }
    const normalizedHosts = Object.freeze(
      adapter.hosts.map((host) => normalizeProviderHost(host)),
    );
    this.#providers.set(adapter.id, {
      ...adapter,
      hosts: normalizedHosts,
    });
  }

  unregister(providerId: string): boolean {
    return this.#providers.delete(providerId);
  }

  has(providerId: string): boolean {
    return this.#providers.has(providerId);
  }

  get(providerId: string): ProviderAdapter | undefined {
    return this.#providers.get(providerId);
  }

  list(): readonly ProviderAdapter[] {
    return [...this.#providers.values()];
  }

  supportsTargetLanguage(
    providerId: string,
    targetLanguage: string,
  ): boolean {
    const adapter = this.#providers.get(providerId);
    if (!adapter) {
      return false;
    }
    const supported = adapter.capabilities.supportedTargetLanguages;
    return supported === "any" || supported.includes(targetLanguage);
  }

  prepareRequest(
    providerId: string,
    input: ProviderBuildInput,
    credential: string | null,
  ): { readonly adapter: ProviderAdapter; readonly request: ProviderRequest } {
    const adapter = this.#providers.get(providerId);
    if (!adapter) {
      throw new TypeError(`Provider "${providerId}" is not registered.`);
    }

    const template = adapter.buildRequest(input);
    const request = attachProviderAuth(adapter, template, credential);
    return { adapter, request };
  }
}
