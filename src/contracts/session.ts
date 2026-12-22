import { object, refine } from "./validation.js";
import type { Infer } from "./validation.js";
import { ContentRefSchema } from "./identity.js";
import {
  IdentifierSchema,
  NonNegativeIntegerSchema,
  TimestampSchema,
} from "./primitives.js";

export const SessionLeaseSchema = refine(
  object({
    leaseId: IdentifierSchema,
    sessionId: IdentifierSchema,
    ownerDocumentId: IdentifierSchema,
    content: ContentRefSchema,
    settingsRevision: NonNegativeIntegerSchema,
    issuedAt: TimestampSchema,
    expiresAt: TimestampSchema,
  }),
  (lease) => lease.expiresAt > lease.issuedAt,
  "Lease expiry must be later than its issue time.",
);

export const SessionLeaseRequestPayloadSchema = object({
  sessionId: IdentifierSchema,
  ownerDocumentId: IdentifierSchema,
  content: ContentRefSchema,
  settingsRevision: NonNegativeIntegerSchema,
});

export const SessionLeaseGrantPayloadSchema = object({
  lease: SessionLeaseSchema,
});

export const SessionReleasePayloadSchema = object({
  leaseId: IdentifierSchema,
});

export const isSessionLeaseActive = (
  lease: Readonly<{ expiresAt: number }>,
  now: number,
): boolean => now < lease.expiresAt;

export type SessionLease = Infer<typeof SessionLeaseSchema>;
export type SessionLeaseRequestPayload = Infer<
  typeof SessionLeaseRequestPayloadSchema
>;
