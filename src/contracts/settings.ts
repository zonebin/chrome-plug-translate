import {
  boolean,
  enumValue,
  nullable,
  number,
  object,
  optional,
  string,
} from "./validation.js";
import type { Infer } from "./validation.js";
import {
  IdentifierSchema,
  LanguageTagSchema,
  NonNegativeIntegerSchema,
  UnitIntervalSchema,
} from "./primitives.js";

const HexColorSchema = string({
  minLength: 7,
  maxLength: 7,
  pattern: /^#[0-9A-Fa-f]{6}$/,
});

const ProviderIdSchema = nullable(IdentifierSchema);
const LanguageChoiceSchema = nullable(LanguageTagSchema);

export const DisplaySettingsSchema = object({
  fontSizePx: number({ integer: true, min: 8, max: 96 }),
  originalColor: HexColorSchema,
  translationColor: HexColorSchema,
  backgroundOpacity: UnitIntervalSchema,
  bottomOffsetPx: number({ integer: true, min: 0, max: 500 }),
});

export const SubtitleSettingsSchema = object({
  enabled: boolean(),
  mode: enumValue(["off", "classic", "learning"] as const),
  showOriginal: boolean(),
  showTranslation: boolean(),
  targetLanguage: LanguageTagSchema,
  sourceLanguage: LanguageChoiceSchema,
});

export const ArticleSettingsSchema = object({
  enabled: boolean(),
  targetLanguage: LanguageTagSchema,
});

export const PublicSettingsSchema = object({
  enabled: boolean(),
  preferredProviderId: ProviderIdSchema,
  display: DisplaySettingsSchema,
  subtitles: SubtitleSettingsSchema,
  articles: ArticleSettingsSchema,
});

const DisplaySettingsPatchSchema = object(
  {
    fontSizePx: optional(number({ integer: true, min: 8, max: 96 })),
    originalColor: optional(HexColorSchema),
    translationColor: optional(HexColorSchema),
    backgroundOpacity: optional(UnitIntervalSchema),
    bottomOffsetPx: optional(number({ integer: true, min: 0, max: 500 })),
  },
  { requireAtLeastOne: true },
);

const SubtitleSettingsPatchSchema = object(
  {
    enabled: optional(boolean()),
    mode: optional(enumValue(["off", "classic", "learning"] as const)),
    showOriginal: optional(boolean()),
    showTranslation: optional(boolean()),
    targetLanguage: optional(LanguageTagSchema),
    sourceLanguage: optional(LanguageChoiceSchema),
  },
  { requireAtLeastOne: true },
);

const ArticleSettingsPatchSchema = object(
  {
    enabled: optional(boolean()),
    targetLanguage: optional(LanguageTagSchema),
  },
  { requireAtLeastOne: true },
);

export const SettingsPatchSchema = object(
  {
    enabled: optional(boolean()),
    preferredProviderId: optional(ProviderIdSchema),
    display: optional(DisplaySettingsPatchSchema),
    subtitles: optional(SubtitleSettingsPatchSchema),
    articles: optional(ArticleSettingsPatchSchema),
  },
  { requireAtLeastOne: true },
);

export const SettingsSnapshotSchema = object({
  revision: NonNegativeIntegerSchema,
  settings: PublicSettingsSchema,
});

export const SettingsCommitPayloadSchema = object({
  expectedRevision: NonNegativeIntegerSchema,
  patch: SettingsPatchSchema,
});

export const SettingsSnapshotPayloadSchema = object({
  snapshot: SettingsSnapshotSchema,
});

export type DisplaySettings = Infer<typeof DisplaySettingsSchema>;
export type SubtitleSettings = Infer<typeof SubtitleSettingsSchema>;
export type ArticleSettings = Infer<typeof ArticleSettingsSchema>;
export type PublicSettings = Infer<typeof PublicSettingsSchema>;
export type SettingsPatch = Infer<typeof SettingsPatchSchema>;
export type SettingsSnapshot = Infer<typeof SettingsSnapshotSchema>;
export type SettingsCommitPayload = Infer<typeof SettingsCommitPayloadSchema>;
