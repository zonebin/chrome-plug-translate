import {
  array,
  boolean,
  enumValue,
  literal,
  nullable,
  number,
  object,
  refine,
  string,
  union,
} from "./validation.js";
import type { Infer } from "./validation.js";
import { SafeTranslationErrorSchema } from "./errors.js";
import { ContentRefSchema } from "./identity.js";
import {
  CancellationReasonSchema,
  IdentifierSchema,
  LanguageTagSchema,
  NonNegativeIntegerSchema,
  Sha256Schema,
  TimestampSchema,
} from "./primitives.js";

export const MAX_TRANSLATION_SEGMENT_CHARS = 131_072;
export const MAX_PAGE_OBSERVATION_CUES = 20_000;
export const MAX_PAGE_OBSERVATION_TEXT_CHARS = 65_536;

export const ProviderDisclosureSchema = refine(
  object({
    requestedProviderId: IdentifierSchema,
    effectiveProviderId: IdentifierSchema,
    fellBack: boolean(),
    fallbackReason: nullable(enumValue([
      "cancelled",
      "retryable",
      "rate-limited",
      "non-retryable",
      "configuration",
      "authentication",
      "invalid-response",
      "unknown",
    ] as const)),
  }),
  (value) =>
    value.fellBack
      ? value.requestedProviderId !== value.effectiveProviderId &&
        value.fallbackReason !== null
      : value.requestedProviderId === value.effectiveProviderId &&
        value.fallbackReason === null,
  "Fallback disclosure must identify the requested and effective providers consistently.",
);

export const TranslationRequestPayloadSchema = object({
  leaseId: IdentifierSchema,
  jobId: IdentifierSchema,
  content: ContentRefSchema,
  segmentId: IdentifierSchema,
  sourceText: string({
    minLength: 1,
    maxLength: MAX_TRANSLATION_SEGMENT_CHARS,
  }),
  targetLanguage: LanguageTagSchema,
  settingsRevision: NonNegativeIntegerSchema,
});

export const TranslationCancelPayloadSchema = object({
  leaseId: IdentifierSchema,
  jobId: IdentifierSchema,
  reason: CancellationReasonSchema,
});

export const TranslationResultPayloadSchema = object({
  leaseId: IdentifierSchema,
  jobId: IdentifierSchema,
  content: ContentRefSchema,
  segmentId: IdentifierSchema,
  targetLanguage: LanguageTagSchema,
  settingsRevision: NonNegativeIntegerSchema,
  translatedText: string({
    minLength: 1,
    maxLength: MAX_TRANSLATION_SEGMENT_CHARS,
  }),
  provider: ProviderDisclosureSchema,
});

export const TranslationFailurePayloadSchema = object({
  leaseId: IdentifierSchema,
  jobId: IdentifierSchema,
  content: ContentRefSchema,
  segmentId: IdentifierSchema,
  targetLanguage: LanguageTagSchema,
  settingsRevision: NonNegativeIntegerSchema,
  providerId: IdentifierSchema,
  error: SafeTranslationErrorSchema,
});

export const TranslationAttemptResultSchema = union([
  object({
    status: literal("translated"),
    translatedText: string({ minLength: 1, maxLength: MAX_TRANSLATION_SEGMENT_CHARS }),
    provider: ProviderDisclosureSchema,
  }),
  object({
    status: literal("failed"),
    providerId: IdentifierSchema,
    error: SafeTranslationErrorSchema,
  }),
] as const);

export const SubtitleCueObservationSchema = refine(
  object({
    cueId: IdentifierSchema,
    startMs: TimestampSchema,
    endMs: TimestampSchema,
    text: string({ minLength: 1, maxLength: MAX_PAGE_OBSERVATION_TEXT_CHARS }),
  }),
  (cue) => cue.endMs > cue.startMs,
  "Cue end time must be later than its start time.",
);

export const PageObservationLimitsSchema = object({
  maxBytes: number({ integer: true, min: 1 }),
  maxCues: number({ integer: true, min: 1 }),
  maxTextCharacters: number({ integer: true, min: 1 }),
});

export const PageObservationSchema = object({
  protocolVersion: literal(1),
  type: literal("subtitle.observation"),
  messageId: IdentifierSchema,
  requestId: IdentifierSchema,
  sessionId: IdentifierSchema,
  sequence: NonNegativeIntegerSchema,
  issuedAt: TimestampSchema,
  content: ContentRefSchema,
  sourceRevision: Sha256Schema,
  cues: array(SubtitleCueObservationSchema, {
    maxLength: MAX_PAGE_OBSERVATION_CUES,
  }),
});

export type ProviderDisclosure = Infer<typeof ProviderDisclosureSchema>;
export type TranslationRequestPayload = Infer<
  typeof TranslationRequestPayloadSchema
>;
export type TranslationCancelPayload = Infer<
  typeof TranslationCancelPayloadSchema
>;
export type TranslationResultPayload = Infer<
  typeof TranslationResultPayloadSchema
>;
export type TranslationFailurePayload = Infer<
  typeof TranslationFailurePayloadSchema
>;
export type TranslationAttemptResult = Infer<
  typeof TranslationAttemptResultSchema
>;
export type SubtitleCueObservation = Infer<
  typeof SubtitleCueObservationSchema
>;
