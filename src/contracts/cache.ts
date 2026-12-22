import { boolean, enumValue, nullable, object, refine, string } from "./validation.js";
import type { Infer } from "./validation.js";
import { CacheReferenceSchema } from "./identity.js";
import {
  IdentifierSchema,
  NonNegativeIntegerSchema,
  TimestampSchema,
} from "./primitives.js";
import { MAX_TRANSLATION_SEGMENT_CHARS } from "./translation.js";

export const CacheScopeSchema = enumValue(["content", "global"] as const);

export const CacheReadRequestSchema = object({
  scope: CacheScopeSchema,
  reference: CacheReferenceSchema,
  touchOnRead: boolean(),
});

export const CacheWriteRequestSchema = object({
  scope: CacheScopeSchema,
  reference: CacheReferenceSchema,
  translatedText: string({
    minLength: 1,
    maxLength: MAX_TRANSLATION_SEGMENT_CHARS,
  }),
  expiresAt: nullable(TimestampSchema),
  expectedEntryVersion: nullable(NonNegativeIntegerSchema),
});

export const CacheInvalidationRequestSchema = refine(
  object({
    scope: CacheScopeSchema,
    contentSourceId: nullable(IdentifierSchema),
    targetLanguage: nullable(IdentifierSchema),
    providerId: nullable(IdentifierSchema),
    clearAll: boolean(),
  }),
  (request) =>
    request.clearAll ||
    request.contentSourceId !== null ||
    request.targetLanguage !== null ||
    request.providerId !== null,
  "Invalidation must clear all entries or select at least one filter.",
);

export type CacheScope = Infer<typeof CacheScopeSchema>;
export type CacheReadRequest = Infer<typeof CacheReadRequestSchema>;
export type CacheWriteRequest = Infer<typeof CacheWriteRequestSchema>;
export type CacheInvalidationRequest = Infer<
  typeof CacheInvalidationRequestSchema
>;
