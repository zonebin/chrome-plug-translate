import { nullable, object, optional, string } from "./validation.js";
import type { Infer } from "./validation.js";
import {
  IdentifierSchema,
  LanguageTagSchema,
  NonNegativeIntegerSchema,
  Sha256Schema,
} from "./primitives.js";

export const ContentRefSchema = object({
  sourceKind: IdentifierSchema,
  sourceId: IdentifierSchema,
  contentVersion: IdentifierSchema,
  sourceHash: Sha256Schema,
});

export const SegmentRefSchema = object({
  content: ContentRefSchema,
  segmentId: IdentifierSchema,
  sourceHash: Sha256Schema,
});

export const CacheKeyPartsSchema = object({
  content: ContentRefSchema,
  segmentId: IdentifierSchema,
  sourceTextHash: Sha256Schema,
  sourceLanguage: optional(nullable(LanguageTagSchema)),
  targetLanguage: LanguageTagSchema,
  providerId: IdentifierSchema,
  modelId: IdentifierSchema,
  endpointOrigin: optional(nullable(string({ minLength: 1, maxLength: 256 }))),
  promptVersion: IdentifierSchema,
});

export const CacheReferenceSchema = object({
  key: Sha256Schema,
  parts: CacheKeyPartsSchema,
  entryVersion: NonNegativeIntegerSchema,
  byteLength: NonNegativeIntegerSchema,
});

export type ContentRef = Infer<typeof ContentRefSchema>;
export type SegmentRef = Infer<typeof SegmentRefSchema>;
export type CacheKeyParts = Infer<typeof CacheKeyPartsSchema>;
export type CacheReference = Infer<typeof CacheReferenceSchema>;
