import { enumValue, number, string } from "./validation.js";

export const ProtocolVersion = 1 as const;

export const IdentifierSchema = string({
  minLength: 1,
  maxLength: 128,
  pattern: /^[A-Za-z0-9][A-Za-z0-9._:-]*$/,
});

export const SemanticVersionSchema = string({
  minLength: 1,
  maxLength: 64,
  pattern: /^[0-9]+(?:\.[0-9]+){0,2}(?:-[0-9A-Za-z.-]+)?$/,
});

export const LanguageTagSchema = string({
  minLength: 2,
  maxLength: 35,
  pattern: /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/,
});

export const Sha256Schema = string({
  minLength: 64,
  maxLength: 64,
  pattern: /^[a-f0-9]{64}$/,
});

export const TimestampSchema = number({ integer: true, min: 0 });
export const NonNegativeIntegerSchema = number({ integer: true, min: 0 });
export const PositiveIntegerSchema = number({ integer: true, min: 1 });
export const UnitIntervalSchema = number({ min: 0, max: 1 });
export const HttpStatusSchema = number({ integer: true, min: 100, max: 599 });

export const CancellationReasonSchema = enumValue([
  "user",
  "hidden",
  "paused",
  "navigated",
  "content-changed",
  "settings-changed",
  "disabled",
  "shutdown",
  "timeout",
] as const);
