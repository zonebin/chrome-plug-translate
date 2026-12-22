import {
  CacheKeyPartsSchema,
  utf8ByteLength,
  validate,
} from "../../contracts/index.js";
import type { CacheKeyParts, CacheReference } from "./types.js";

const HEX = "0123456789abcdef";

const toHex = (bytes: Uint8Array): string => {
  let output = "";
  for (const byte of bytes) {
    output += HEX[(byte >>> 4) & 0x0f] ?? "0";
    output += HEX[byte & 0x0f] ?? "0";
  }
  return output;
};

export const canonicalizeCacheParts = (parts: CacheKeyParts): string =>
  JSON.stringify([
    parts.content.sourceKind,
    parts.content.sourceId,
    parts.content.contentVersion,
    parts.content.sourceHash,
    parts.segmentId,
    parts.sourceTextHash,
    parts.sourceLanguage ?? null,
    parts.targetLanguage,
    parts.providerId,
    parts.modelId,
    parts.endpointOrigin ?? null,
    parts.promptVersion,
  ]);

export const sha256Hex = async (value: string): Promise<string> => {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new TypeError("Web Crypto SHA-256 is not available in this context.");
  }
  const digest = await subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return toHex(new Uint8Array(digest));
};

export const computeCacheKey = async (parts: CacheKeyParts): Promise<string> => {
  const parsed = validate(CacheKeyPartsSchema, parts);
  if (!parsed.ok) {
    throw new TypeError("Cache key parts do not satisfy the cache contract.");
  }
  return sha256Hex(canonicalizeCacheParts(parsed.value));
};

export const createCacheReference = async (
  parts: CacheKeyParts,
  translatedText: string,
  entryVersion = 0,
): Promise<CacheReference> => {
  const parsed = validate(CacheKeyPartsSchema, parts);
  if (!parsed.ok) {
    throw new TypeError("Cache key parts do not satisfy the cache contract.");
  }
  if (!Number.isSafeInteger(entryVersion) || entryVersion < 0) {
    throw new TypeError("Cache entry version must be a non-negative safe integer.");
  }
  return {
    key: await computeCacheKey(parsed.value),
    parts: parsed.value,
    entryVersion,
    byteLength: utf8ByteLength(translatedText),
  };
};

export const sameCacheParts = (
  left: CacheKeyParts,
  right: CacheKeyParts,
): boolean =>
  left.content.sourceKind === right.content.sourceKind &&
  left.content.sourceId === right.content.sourceId &&
  left.content.contentVersion === right.content.contentVersion &&
  left.content.sourceHash === right.content.sourceHash &&
  left.segmentId === right.segmentId &&
  left.sourceTextHash === right.sourceTextHash &&
  (left.sourceLanguage ?? null) === (right.sourceLanguage ?? null) &&
  left.targetLanguage === right.targetLanguage &&
  left.providerId === right.providerId &&
  left.modelId === right.modelId &&
  (left.endpointOrigin ?? null) === (right.endpointOrigin ?? null) &&
  left.promptVersion === right.promptVersion;
