import { boolean, enumValue, object, string, union } from "./validation.js";
import type { Infer } from "./validation.js";
import { IdentifierSchema } from "./primitives.js";

export const CredentialIdSchema = IdentifierSchema;

export const CredentialSetPayloadSchema = object({
  action: enumValue(["set"] as const),
  credentialId: CredentialIdSchema,
  secret: string({ minLength: 1, maxLength: 8_192 }),
});

export const CredentialClearPayloadSchema = object({
  action: enumValue(["clear"] as const),
  credentialId: CredentialIdSchema,
});

export const CredentialStatusPayloadSchema = object({
  action: enumValue(["status"] as const),
  credentialId: CredentialIdSchema,
});

export const CredentialCommandPayloadSchema = union([
  CredentialSetPayloadSchema,
  CredentialClearPayloadSchema,
  CredentialStatusPayloadSchema,
] as const);

export const CredentialStatusResultPayloadSchema = object({
  credentialId: CredentialIdSchema,
  configured: boolean(),
});

export const CredentialCommandResultPayloadSchema = object({
  credentialId: CredentialIdSchema,
  configured: boolean(),
});

export type CredentialCommandPayload = Infer<
  typeof CredentialCommandPayloadSchema
>;
export type CredentialStatusResultPayload = Infer<
  typeof CredentialStatusResultPayloadSchema
>;
export type CredentialCommandResultPayload = Infer<
  typeof CredentialCommandResultPayloadSchema
>;
