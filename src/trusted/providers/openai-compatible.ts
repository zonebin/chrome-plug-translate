import { MAX_TRANSLATION_SEGMENT_CHARS } from "../../contracts/index.js";
import {
  MAX_PROVIDER_RESPONSE_BODY_CHARS,
  normalizeProviderHost,
} from "./request-policy.js";
import { ProviderInvocationError } from "./types.js";
import type {
  ProviderAdapter,
  ProviderBuildInput,
  ProviderParseFailure,
  ProviderParseResult,
  ProviderProtocol,
  ProviderRequestTemplate,
} from "./types.js";

export interface OpenAiCompatibleProviderConfig {
  readonly id: string;
  readonly displayNameKey: string;
  readonly baseUrl: string;
  readonly allowedProtocols?: readonly ProviderProtocol[];
  readonly promptVersion?: string;
  readonly maxSegmentCharacters?: number;
}

const DEFAULT_PROMPT_VERSION = "openai-compatible-subtitle-v1";
const DEFAULT_ALLOWED_PROTOCOLS: readonly ProviderProtocol[] = ["https:"];

const invalidResponse = (
  code: string,
  providerCode?: string,
): ProviderParseFailure =>
  providerCode === undefined
    ? { code, messageKey: "translation.error.invalidResponse" }
    : {
        code,
        messageKey: "translation.error.invalidResponse",
        providerCode,
      };

const parseBaseUrl = (
  value: string,
  allowedProtocols: readonly ProviderProtocol[],
): URL => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError("Provider baseUrl must be an absolute URL.");
  }
  if (!allowedProtocols.includes(url.protocol as ProviderProtocol)) {
    throw new TypeError(
      `Provider baseUrl protocol must be one of: ${allowedProtocols.join(", ")}.`,
    );
  }
  if (
    url.hostname.length === 0 ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.search.length > 0 ||
    url.hash.length > 0
  ) {
    throw new TypeError(
      "Provider baseUrl must identify a concrete origin without credentials, query, or fragment.",
    );
  }
  return url;
};

const normalizeBaseUrl = (value: string): string => value.replace(/\/+$/u, "");

const buildSystemPrompt = (targetLanguage: string): string =>
  "You are a professional subtitle translator. Translate the user's subtitle text into " +
  `${targetLanguage}. Preserve meaning, tone and emphasis. ` +
  "Return ONLY the translated text with no quotes, no explanations, no notes. " +
  "Keep line breaks and punctuation natural.";

export const createOpenAiCompatibleProvider = (
  config: OpenAiCompatibleProviderConfig,
): ProviderAdapter => {
  const allowedProtocols = config.allowedProtocols ?? DEFAULT_ALLOWED_PROTOCOLS;
  if (allowedProtocols.length === 0) {
    throw new TypeError("At least one allowed protocol is required.");
  }
  const parsedBaseUrl = parseBaseUrl(config.baseUrl, allowedProtocols);
  const protocol = parsedBaseUrl.protocol as ProviderProtocol;
  const host = normalizeProviderHost({
    protocol,
    host: parsedBaseUrl.hostname.toLowerCase(),
    ...(parsedBaseUrl.port.length > 0
      ? { port: Number(parsedBaseUrl.port) }
      : {}),
  });

  const promptVersion = config.promptVersion ?? DEFAULT_PROMPT_VERSION;
  const maxSegmentCharacters =
    config.maxSegmentCharacters ?? MAX_TRANSLATION_SEGMENT_CHARS;

  return {
    id: config.id,
    displayNameKey: config.displayNameKey,
    hosts: [host],
    auth: { kind: "bearer", headerName: "Authorization" },
    capabilities: {
      supportedTargetLanguages: "any",
      maxSegmentCharacters,
      promptVersion,
    },
    buildRequest(input: ProviderBuildInput): ProviderRequestTemplate {
      const baseUrl = normalizeBaseUrl(input.baseUrl);
      if (baseUrl.length === 0) {
        throw new ProviderInvocationError(
          "configuration",
          "BASE_URL_REQUIRED",
          "translation.error.configuration",
        );
      }
      const modelId = input.modelId.trim();
      if (modelId.length === 0) {
        throw new ProviderInvocationError(
          "configuration",
          "MODEL_REQUIRED",
          "translation.error.configuration",
        );
      }
      if (input.targetLanguage.length === 0) {
        throw new ProviderInvocationError(
          "configuration",
          "TARGET_LANGUAGE_REQUIRED",
          "translation.error.configuration",
        );
      }

      const body = JSON.stringify({
        model: modelId,
        temperature: 0.2,
        messages: [
          { role: "system", content: buildSystemPrompt(input.targetLanguage) },
          { role: "user", content: input.sourceText },
        ],
      });

      return {
        url: `${baseUrl}/chat/completions`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body,
      };
    },
    parseResponse(response): ProviderParseResult {
      if (response.bodyText.length > MAX_PROVIDER_RESPONSE_BODY_CHARS) {
        return {
          ok: false,
          error: invalidResponse("OPENAI_RESPONSE_TOO_LARGE"),
        };
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(response.bodyText) as unknown;
      } catch {
        return { ok: false, error: invalidResponse("OPENAI_INVALID_JSON") };
      }

      if (typeof parsed !== "object" || parsed === null) {
        return { ok: false, error: invalidResponse("OPENAI_MALFORMED_RESPONSE") };
      }

      const choices = (parsed as { choices?: unknown }).choices;
      if (!Array.isArray(choices) || choices.length === 0) {
        return { ok: false, error: invalidResponse("OPENAI_MALFORMED_RESPONSE") };
      }
      const first = choices[0] as {
        message?: { content?: unknown };
        finish_reason?: unknown;
      } | null;
      const content = first?.message?.content;
      if (typeof content !== "string") {
        return { ok: false, error: invalidResponse("OPENAI_MALFORMED_RESPONSE") };
      }

      const translatedText = content.trim();
      if (translatedText.length === 0) {
        const providerCode =
          typeof first?.finish_reason === "string" ? first.finish_reason : undefined;
        return {
          ok: false,
          error: invalidResponse("OPENAI_EMPTY_RESPONSE", providerCode),
        };
      }

      return { ok: true, translatedText };
    },
  };
};

export interface AuthorizedOpenAiCompatibleProviderConfig {
  readonly id: string;
  readonly displayNameKey: string;
  readonly baseUrl: string;
  readonly allowedProtocols?: readonly ProviderProtocol[];
  readonly promptVersion?: string;
  readonly maxSegmentCharacters?: number;
}

export const createAuthorizedOpenAiCompatibleProvider = (
  config: AuthorizedOpenAiCompatibleProviderConfig,
): ProviderAdapter =>
  createOpenAiCompatibleProvider({
    ...config,
    allowedProtocols: config.allowedProtocols ?? DEFAULT_ALLOWED_PROTOCOLS,
  });
