import { MAX_TRANSLATION_SEGMENT_CHARS } from "../../contracts/index.js";
import { MAX_PROVIDER_RESPONSE_BODY_CHARS } from "./request-policy.js";
import type {
  ProviderAdapter,
  ProviderBuildInput,
  ProviderParseResult,
  ProviderRequestTemplate,
} from "./types.js";

const GOOGLE_FREE_ORIGIN = "https://translate.googleapis.com";
const GOOGLE_FREE_PATH = "/translate_a/single";

const parseFailure = (
  code: string,
  providerCode?: string,
): { readonly ok: false; readonly error: {
  readonly code: string;
  readonly messageKey: string;
  readonly providerCode?: string;
} } =>
  providerCode === undefined
    ? {
        ok: false,
        error: { code, messageKey: "translation.error.invalidResponse" },
      }
    : {
        ok: false,
        error: {
          code,
          messageKey: "translation.error.invalidResponse",
          providerCode,
        },
      };

export const createGoogleFreeProvider = (): ProviderAdapter => ({
  id: "google",
  displayNameKey: "provider.googleFree",
  hosts: [{ protocol: "https:", host: "translate.googleapis.com" }],
  auth: { kind: "none" },
  capabilities: {
    supportedTargetLanguages: "any",
    maxSegmentCharacters: MAX_TRANSLATION_SEGMENT_CHARS,
    promptVersion: "google-free-v1",
  },
  buildRequest(input: ProviderBuildInput): ProviderRequestTemplate {
    const url = new URL(GOOGLE_FREE_PATH, GOOGLE_FREE_ORIGIN);
    url.searchParams.set("client", "gtx");
    url.searchParams.set(
      "sl",
      input.sourceLanguage === null || input.sourceLanguage === "auto"
        ? "auto"
        : input.sourceLanguage,
    );
    url.searchParams.set("tl", input.targetLanguage);
    url.searchParams.set("dt", "t");
    url.searchParams.set("q", input.sourceText);

    return {
      url: url.toString(),
      method: "GET",
      headers: { Accept: "application/json" },
      body: null,
    };
  },
  parseResponse(response): ProviderParseResult {
    if (response.bodyText.length > MAX_PROVIDER_RESPONSE_BODY_CHARS) {
      return parseFailure("GOOGLE_RESPONSE_TOO_LARGE");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(response.bodyText) as unknown;
    } catch {
      return parseFailure("GOOGLE_INVALID_JSON");
    }

    if (!Array.isArray(parsed) || !Array.isArray(parsed[0])) {
      return parseFailure("GOOGLE_MALFORMED_RESPONSE");
    }

    let output = "";
    for (const segment of parsed[0] as unknown[]) {
      if (Array.isArray(segment) && typeof segment[0] === "string") {
        output += segment[0];
      }
    }

    const translatedText = output.trim();
    if (translatedText.length === 0) {
      return parseFailure("GOOGLE_EMPTY_RESPONSE");
    }
    return { ok: true, translatedText };
  },
});
