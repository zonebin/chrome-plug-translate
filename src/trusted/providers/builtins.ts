import { createGoogleFreeProvider } from "./google-free.js";
import { createOpenAiCompatibleProvider } from "./openai-compatible.js";
import { ProviderRegistry } from "./registry.js";
import type { ProviderAdapter } from "./types.js";

export interface BuiltinProviderDefinition {
  readonly adapter: ProviderAdapter;
  readonly defaultBaseUrl: string;
  readonly defaultModelId: string;
}

export const OPENAI_BASE_URL = "https://api.openai.com/v1";
export const DEEPSEEK_BASE_URL = "https://api.deepseek.com/v1";
export const GOOGLE_FREE_BASE_URL = "https://translate.googleapis.com";

export const BUILTIN_PROVIDER_DEFINITIONS: readonly BuiltinProviderDefinition[] =
  Object.freeze([
    Object.freeze({
      adapter: createOpenAiCompatibleProvider({
        id: "openai",
        displayNameKey: "provider.openai",
        baseUrl: OPENAI_BASE_URL,
        promptVersion: "openai-compatible-subtitle-v1",
      }),
      defaultBaseUrl: OPENAI_BASE_URL,
      defaultModelId: "gpt-4o-mini",
    }),
    Object.freeze({
      adapter: createOpenAiCompatibleProvider({
        id: "deepseek",
        displayNameKey: "provider.deepseek",
        baseUrl: DEEPSEEK_BASE_URL,
        promptVersion: "openai-compatible-subtitle-v1",
      }),
      defaultBaseUrl: DEEPSEEK_BASE_URL,
      defaultModelId: "deepseek-chat",
    }),
    Object.freeze({
      adapter: createGoogleFreeProvider(),
      defaultBaseUrl: GOOGLE_FREE_BASE_URL,
      defaultModelId: "google-free",
    }),
  ]);

export const createBuiltinProviderRegistry = (): ProviderRegistry =>
  new ProviderRegistry(BUILTIN_PROVIDER_DEFINITIONS.map((entry) => entry.adapter));
