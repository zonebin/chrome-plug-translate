import type {
  CancellationSignal,
  Clock,
  ContentRef,
  ErrorCategory,
  ProviderDisclosure,
  RandomSource,
  RequestTransport,
  SafeTranslationError,
  TranslationAttemptResult,
  TranslationExecutionPolicy,
} from "../../contracts/index.js";
import type { ProviderRegistry } from "../providers/index.js";

export type TranslationErrorCategory = ErrorCategory;
export type {
  ContentRef,
  ProviderDisclosure,
  SafeTranslationError,
  TranslationAttemptResult,
  TranslationExecutionPolicy,
};

export interface Timer {
  schedule(delayMs: number, callback: () => void): () => void;
}

export interface CredentialAccessor {
  getCredential(providerId: string): string | null;
}

export interface TranslationTarget {
  readonly providerId: string;
  readonly modelId: string;
  readonly baseUrl: string;
  readonly promptVersion: string;
}

export interface TranslationJob {
  readonly jobId: string;
  readonly sessionId: string;
  readonly leaseId: string;
  readonly settingsRevision: number;
  readonly content: ContentRef;
  readonly segmentId: string;
  readonly sourceText: string;
  readonly sourceLanguage: string | null;
  readonly targetLanguage: string;
  readonly primary: TranslationTarget;
  readonly dedupeKey?: string;
  readonly signal?: CancellationSignal;
}

export interface ExecuteOptions {
  readonly resolveFallback?: (providerId: string) => TranslationTarget | null;
}

export interface TranslationExecutorDependencies {
  readonly clock: Clock;
  readonly timer?: Timer;
  readonly transport: RequestTransport;
  readonly registry: ProviderRegistry;
  readonly credentials: CredentialAccessor;
  readonly random?: RandomSource;
}
