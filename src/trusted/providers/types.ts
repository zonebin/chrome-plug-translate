import type { ResponseEnvelope } from "../../contracts/index.js";

export type ProviderHttpMethod = "GET" | "POST" | "PUT" | "DELETE";

export type ProviderProtocol = "https:" | "http:";

export interface ProviderHost {
  readonly protocol: ProviderProtocol;
  readonly host: string;
  readonly port?: number;
}

export type ProviderAuthPlacement =
  | { readonly kind: "none" }
  | { readonly kind: "bearer"; readonly headerName: string }
  | { readonly kind: "header"; readonly headerName: string };

export interface ProviderCapabilities {
  readonly supportedTargetLanguages: "any" | readonly string[];
  readonly maxSegmentCharacters: number;
  readonly promptVersion: string;
}

export interface ProviderBuildInput {
  readonly sourceText: string;
  readonly sourceLanguage: string | null;
  readonly targetLanguage: string;
  readonly modelId: string;
  readonly baseUrl: string;
}

export interface ProviderRequestTemplate {
  readonly url: string;
  readonly method: ProviderHttpMethod;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | null;
}

export interface ProviderRequest {
  readonly url: string;
  readonly method: ProviderHttpMethod;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | null;
}

export interface ProviderResponseContext {
  readonly sourceText: string;
  readonly targetLanguage: string;
}

export interface ProviderParseFailure {
  readonly code: string;
  readonly messageKey: string;
  readonly providerCode?: string;
}

export type ProviderParseResult =
  | { readonly ok: true; readonly translatedText: string }
  | { readonly ok: false; readonly error: ProviderParseFailure };

export interface ProviderAdapter {
  readonly id: string;
  readonly displayNameKey: string;
  readonly hosts: readonly ProviderHost[];
  readonly auth: ProviderAuthPlacement;
  readonly capabilities: ProviderCapabilities;
  buildRequest(input: ProviderBuildInput): ProviderRequestTemplate;
  parseResponse(
    response: ResponseEnvelope,
    context: ProviderResponseContext,
  ): ProviderParseResult;
}

export type ProviderInvocationErrorCategory =
  | "configuration"
  | "non-retryable";

export class ProviderInvocationError extends Error {
  readonly category: ProviderInvocationErrorCategory;
  readonly code: string;
  readonly messageKey: string;

  constructor(
    category: ProviderInvocationErrorCategory,
    code: string,
    messageKey: string,
  ) {
    super(code);
    this.name = "ProviderInvocationError";
    this.category = category;
    this.code = code;
    this.messageKey = messageKey;
  }
}
