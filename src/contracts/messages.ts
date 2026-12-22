import {
  enumValue,
  jsonByteLength,
  literal,
  nullable,
  object,
  parseJson,
  refine,
  union,
  validate,
  utf8ByteLength,
} from "./validation.js";
import type {
  Schema,
  ValidationIssue,
  ValidationOptions,
  ValidationResult,
} from "./validation.js";
import {
  CredentialClearPayloadSchema,
  CredentialCommandResultPayloadSchema,
  CredentialSetPayloadSchema,
  CredentialStatusPayloadSchema,
  CredentialStatusResultPayloadSchema,
} from "./credentials.js";
import {
  PageObservationSchema,
  TranslationCancelPayloadSchema,
  TranslationFailurePayloadSchema,
  TranslationRequestPayloadSchema,
  TranslationResultPayloadSchema,
} from "./translation.js";
import {
  IdentifierSchema,
  ProtocolVersion,
  TimestampSchema,
} from "./primitives.js";
import {
  SessionLeaseGrantPayloadSchema,
  SessionLeaseRequestPayloadSchema,
  SessionReleasePayloadSchema,
} from "./session.js";
import {
  SettingsCommitPayloadSchema,
  SettingsSnapshotPayloadSchema,
} from "./settings.js";
import type { Infer } from "./validation.js";

type Correlation = "request" | "response" | "event";

const emptyPayloadSchema = object({});

const messageSchema = <
  const Type extends string,
  const PayloadSchema extends Schema<unknown>,
>(
  type: Type,
  payload: PayloadSchema,
  correlation: Correlation,
): Schema<{
  readonly protocolVersion: 1;
  readonly messageId: string;
  readonly requestId: string | null;
  readonly type: Type;
  readonly issuedAt: number;
  readonly payload: Infer<PayloadSchema>;
}> =>
  refine(
    object({
      protocolVersion: literal(ProtocolVersion),
      messageId: IdentifierSchema,
      requestId: nullable(IdentifierSchema),
      type: literal(type),
      issuedAt: TimestampSchema,
      payload,
    }),
    (message) => {
      if (correlation === "request") {
        return message.requestId === message.messageId;
      }
      if (correlation === "response") {
        return message.requestId !== null;
      }
      return true;
    },
    correlation === "request"
      ? "Request messages must use requestId equal to messageId."
      : "Response messages must identify their requestId.",
  ) as unknown as Schema<{
    readonly protocolVersion: 1;
    readonly messageId: string;
    readonly requestId: string | null;
    readonly type: Type;
    readonly issuedAt: number;
    readonly payload: Infer<PayloadSchema>;
  }>;

const SettingsGetMessageSchema = messageSchema(
  "settings.get",
  emptyPayloadSchema,
  "request",
);
const SettingsCommitMessageSchema = messageSchema(
  "settings.commit",
  SettingsCommitPayloadSchema,
  "request",
);
const CredentialSetMessageSchema = messageSchema(
  "credential.set",
  CredentialSetPayloadSchema,
  "request",
);
const CredentialClearMessageSchema = messageSchema(
  "credential.clear",
  CredentialClearPayloadSchema,
  "request",
);
const CredentialStatusMessageSchema = messageSchema(
  "credential.status",
  CredentialStatusPayloadSchema,
  "request",
);
const SessionLeaseRequestMessageSchema = messageSchema(
  "session.lease.request",
  SessionLeaseRequestPayloadSchema,
  "request",
);
const SessionReleaseMessageSchema = messageSchema(
  "session.release",
  SessionReleasePayloadSchema,
  "request",
);
const TranslationRequestMessageSchema = messageSchema(
  "translation.request",
  TranslationRequestPayloadSchema,
  "request",
);
const TranslationCancelMessageSchema = messageSchema(
  "translation.cancel",
  TranslationCancelPayloadSchema,
  "request",
);

const SettingsSnapshotMessageSchema = messageSchema(
  "settings.snapshot",
  SettingsSnapshotPayloadSchema,
  "response",
);
const SettingsCommittedMessageSchema = messageSchema(
  "settings.committed",
  SettingsSnapshotPayloadSchema,
  "response",
);
const SettingsChangedMessageSchema = messageSchema(
  "settings.changed",
  SettingsSnapshotPayloadSchema,
  "event",
);
const CredentialStatusResultMessageSchema = messageSchema(
  "credential.status.result",
  CredentialStatusResultPayloadSchema,
  "response",
);
const CredentialCommandResultMessageSchema = messageSchema(
  "credential.command.result",
  CredentialCommandResultPayloadSchema,
  "response",
);
const SessionLeaseGrantedMessageSchema = messageSchema(
  "session.lease.granted",
  SessionLeaseGrantPayloadSchema,
  "response",
);
const TranslationResultMessageSchema = messageSchema(
  "translation.result",
  TranslationResultPayloadSchema,
  "response",
);
const TranslationFailedMessageSchema = messageSchema(
  "translation.failed",
  TranslationFailurePayloadSchema,
  "response",
);

export const RuntimeMessageSchema = union([
  SettingsGetMessageSchema,
  SettingsCommitMessageSchema,
  CredentialSetMessageSchema,
  CredentialClearMessageSchema,
  CredentialStatusMessageSchema,
  SessionLeaseRequestMessageSchema,
  SessionReleaseMessageSchema,
  TranslationRequestMessageSchema,
  TranslationCancelMessageSchema,
  SettingsSnapshotMessageSchema,
  SettingsCommittedMessageSchema,
  SettingsChangedMessageSchema,
  CredentialStatusResultMessageSchema,
  CredentialCommandResultMessageSchema,
  SessionLeaseGrantedMessageSchema,
  TranslationResultMessageSchema,
  TranslationFailedMessageSchema,
] as const);

export type RuntimeMessage = Infer<typeof RuntimeMessageSchema>;
export type RuntimeMessageType = RuntimeMessage["type"];

export const RuntimeSenderRoleSchema = enumValue([
  "site-script",
  "trusted-extension-page",
  "trusted-background",
] as const);

export type RuntimeSenderRole = Infer<typeof RuntimeSenderRoleSchema>;

const allowedTypesByRole: Readonly<
  Record<RuntimeSenderRole, ReadonlySet<RuntimeMessageType>>
> = {
  "site-script": new Set<RuntimeMessageType>([
    "session.lease.request",
    "session.release",
    "translation.request",
    "translation.cancel",
  ]),
  "trusted-extension-page": new Set<RuntimeMessageType>([
    "settings.get",
    "settings.commit",
    "credential.set",
    "credential.clear",
    "credential.status",
  ]),
  "trusted-background": new Set<RuntimeMessageType>([
    "settings.snapshot",
    "settings.committed",
    "settings.changed",
    "credential.status.result",
    "credential.command.result",
    "session.lease.granted",
    "translation.result",
    "translation.failed",
  ]),
};

export const canSenderSendMessageType = (
  senderRole: RuntimeSenderRole,
  type: RuntimeMessageType,
): boolean => allowedTypesByRole[senderRole].has(type);

const rejected = <T>(path: string, message: string): ValidationResult<T> => ({
  ok: false,
  issues: [
    {
      path,
      code: "invalid_value",
      message,
    },
  ],
});

export const parseRuntimeMessage = (
  value: unknown,
  options?: ValidationOptions,
): ValidationResult<RuntimeMessage> => {
  const measured = jsonByteLength(value, options);
  if (!measured.ok) {
    return measured;
  }

  const parsed = validate(RuntimeMessageSchema, value, options);
  return parsed;
};

export const parseRuntimeMessageFrom = (
  value: unknown,
  senderRole: RuntimeSenderRole,
  options?: ValidationOptions,
): ValidationResult<RuntimeMessage> => {
  const parsed = parseRuntimeMessage(value, options);
  if (!parsed.ok) {
    return parsed;
  }

  if (!canSenderSendMessageType(senderRole, parsed.value.type)) {
    return rejected(
      "$.type",
      `Sender role ${senderRole} is not allowed to send ${parsed.value.type}.`,
    );
  }

  return parsed;
};

export const decodeRuntimeMessage = (
  source: string,
  options?: ValidationOptions,
): ValidationResult<RuntimeMessage> => {
  const parsed = parseJson(RuntimeMessageSchema, source, options);
  return parsed.ok ? parseRuntimeMessage(parsed.value, options) : parsed;
};

export interface RuntimeArrivalOptions {
  readonly senderRole: RuntimeSenderRole;
  readonly now: number;
  readonly maxAgeMs: number;
  readonly maxFutureSkewMs: number;
  readonly seenMessageIds?: ReadonlySet<string>;
}

export const parseRuntimeMessageAt = (
  value: unknown,
  arrival: RuntimeArrivalOptions,
  options?: ValidationOptions,
): ValidationResult<RuntimeMessage> => {
  const parsed = parseRuntimeMessageFrom(value, arrival.senderRole, options);
  if (!parsed.ok) {
    return parsed;
  }

  const ageMs = arrival.now - parsed.value.issuedAt;
  if (ageMs < -arrival.maxFutureSkewMs) {
    return rejected("$.issuedAt", "Message timestamp is too far in the future.");
  }
  if (ageMs > arrival.maxAgeMs) {
    return rejected("$.issuedAt", "Message is older than the accepted arrival window.");
  }
  if (arrival.seenMessageIds?.has(parsed.value.messageId)) {
    return rejected("$.messageId", "Message identifier has already been processed.");
  }

  return parsed;
};

export interface PageObservationLimits {
  readonly maxBytes: number;
  readonly maxCues: number;
  readonly maxTextCharacters: number;
}

export type PageObservation = Infer<typeof PageObservationSchema>;

const pageLimitsIssue = (
  limits: PageObservationLimits,
): ValidationIssue | null => {
  if (
    !Number.isSafeInteger(limits.maxBytes) ||
    limits.maxBytes < 1 ||
    !Number.isSafeInteger(limits.maxCues) ||
    limits.maxCues < 1 ||
    !Number.isSafeInteger(limits.maxTextCharacters) ||
    limits.maxTextCharacters < 1
  ) {
    return {
      path: "$.limits",
      code: "invalid_value",
      message: "Page observation limits must be positive safe integers.",
    };
  }
  return null;
};

export const validatePageObservation = (
  value: unknown,
  limits: PageObservationLimits,
): ValidationResult<PageObservation> => {
  const limitIssue = pageLimitsIssue(limits);
  if (limitIssue) {
    return { ok: false, issues: [limitIssue] };
  }

  const measured = jsonByteLength(value, {
    limits: { maxBytes: limits.maxBytes },
  });
  if (!measured.ok) {
    return measured;
  }

  const parsed = validate(PageObservationSchema, value, {
    limits: {
      maxBytes: limits.maxBytes,
      maxArrayLength: limits.maxCues,
    },
  });
  if (!parsed.ok) {
    return parsed;
  }

  if (parsed.value.cues.length > limits.maxCues) {
    return rejected("$.cues", "Page observation exceeds the cue count limit.");
  }
  if (parsed.value.cues.some((cue) => cue.text.length > limits.maxTextCharacters)) {
    return rejected("$.cues", "Page observation contains an oversized cue.");
  }

  return parsed;
};

export const decodePageObservation = (
  source: string,
  limits: PageObservationLimits,
): ValidationResult<PageObservation> => {
  const limitIssue = pageLimitsIssue(limits);
  if (limitIssue) {
    return { ok: false, issues: [limitIssue] };
  }
  if (utf8ByteLength(source) > limits.maxBytes) {
    return rejected(
      "$",
      `Page observation exceeds the ${limits.maxBytes} byte limit.`,
    );
  }

  const parsed = parseJson(PageObservationSchema, source, {
    limits: {
      maxBytes: limits.maxBytes,
      maxArrayLength: limits.maxCues,
    },
  });
  return parsed.ok ? validatePageObservation(parsed.value, limits) : parsed;
};
