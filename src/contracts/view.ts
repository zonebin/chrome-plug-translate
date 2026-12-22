import {
  array,
  enumValue,
  literal,
  nullable,
  object,
  refine,
  string,
  union,
} from "./validation.js";
import type { Infer } from "./validation.js";
import { SafeTranslationErrorSchema } from "./errors.js";
import { ContentRefSchema } from "./identity.js";
import { IdentifierSchema, NonNegativeIntegerSchema, TimestampSchema } from "./primitives.js";
import {
  MAX_TRANSLATION_SEGMENT_CHARS,
  ProviderDisclosureSchema,
} from "./translation.js";

export const ViewStatusSchema = enumValue([
  "idle",
  "pending",
  "translated",
  "failed",
] as const);

const TranslatedTextSchema = string({
  minLength: 1,
  maxLength: MAX_TRANSLATION_SEGMENT_CHARS,
});

export const SubtitleCueViewModelSchema = refine(
  object({
    segmentId: IdentifierSchema,
    startMs: TimestampSchema,
    endMs: TimestampSchema,
    sourceText: string({
      minLength: 1,
      maxLength: MAX_TRANSLATION_SEGMENT_CHARS,
    }),
    translatedText: nullable(TranslatedTextSchema),
    status: ViewStatusSchema,
    error: nullable(SafeTranslationErrorSchema),
  }),
  (cue) => {
    if (cue.endMs <= cue.startMs) {
      return false;
    }
    if (cue.status === "translated") {
      return cue.translatedText !== null && cue.error === null;
    }
    if (cue.status === "failed") {
      return cue.translatedText === null && cue.error !== null;
    }
    return cue.translatedText === null && cue.error === null;
  },
  "Cue status, translated text, and error must agree.",
);

export const SubtitleViewModelSchema = refine(
  object({
    kind: literal("subtitle"),
    content: ContentRefSchema,
    settingsRevision: NonNegativeIntegerSchema,
    activeSegmentId: nullable(IdentifierSchema),
    provider: nullable(ProviderDisclosureSchema),
    cues: array(SubtitleCueViewModelSchema),
  }),
  (view) =>
    view.activeSegmentId === null ||
    view.cues.some((cue) => cue.segmentId === view.activeSegmentId),
  "Active subtitle segment must exist in the cue collection.",
);

export const ArticleSegmentViewModelSchema = refine(
  object({
    segmentId: IdentifierSchema,
    order: NonNegativeIntegerSchema,
    sourceText: string({
      minLength: 1,
      maxLength: MAX_TRANSLATION_SEGMENT_CHARS,
    }),
    translatedText: nullable(TranslatedTextSchema),
    status: ViewStatusSchema,
    error: nullable(SafeTranslationErrorSchema),
  }),
  (segment) => {
    if (segment.status === "translated") {
      return segment.translatedText !== null && segment.error === null;
    }
    if (segment.status === "failed") {
      return segment.translatedText === null && segment.error !== null;
    }
    return segment.translatedText === null && segment.error === null;
  },
  "Segment status, translated text, and error must agree.",
);

export const ArticleViewModelSchema = object({
  kind: literal("article"),
  content: ContentRefSchema,
  settingsRevision: NonNegativeIntegerSchema,
  provider: nullable(ProviderDisclosureSchema),
  segments: array(ArticleSegmentViewModelSchema),
});

export const TranslationViewModelSchema = union([
  SubtitleViewModelSchema,
  ArticleViewModelSchema,
] as const);

export type ViewStatus = Infer<typeof ViewStatusSchema>;
export type SubtitleCueViewModel = Infer<typeof SubtitleCueViewModelSchema>;
export type SubtitleViewModel = Infer<typeof SubtitleViewModelSchema>;
export type ArticleSegmentViewModel = Infer<
  typeof ArticleSegmentViewModelSchema
>;
export type ArticleViewModel = Infer<typeof ArticleViewModelSchema>;
export type TranslationViewModel = Infer<typeof TranslationViewModelSchema>;
