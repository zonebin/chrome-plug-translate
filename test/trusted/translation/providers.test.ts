import { describe, expect, it } from "vitest";
import { MAX_TRANSLATION_SEGMENT_CHARS } from "../../../src/contracts/index.js";
import {
  DEEPSEEK_BASE_URL,
  GOOGLE_FREE_BASE_URL,
  OPENAI_BASE_URL,
  ProviderInvocationError,
  ProviderRegistry,
  attachProviderAuth,
  createAuthorizedOpenAiCompatibleProvider,
  createBuiltinProviderRegistry,
  normalizeProviderHost,
} from "../../../src/trusted/providers/index.js";
import type { ProviderAdapter } from "../../../src/trusted/providers/index.js";
import { createGoogleFreeProvider } from "../../../src/trusted/providers/google-free.js";
import { FAKE_KEY, createFakeProvider, response } from "./helpers.js";

const openAiInput = {
  sourceText: "hello",
  sourceLanguage: null,
  targetLanguage: "zh-CN",
  modelId: "gpt-4o-mini",
  baseUrl: OPENAI_BASE_URL,
};

const invocationError = (callback: () => unknown): ProviderInvocationError => {
  try {
    callback();
  } catch (error) {
    expect(error).toBeInstanceOf(ProviderInvocationError);
    return error as ProviderInvocationError;
  }
  throw new Error("Expected callback to throw ProviderInvocationError.");
};

describe("provider registry", () => {
  it("registers built-in providers as declarations over exact hosts", () => {
    const registry = createBuiltinProviderRegistry();

    expect(registry.list().map((provider) => provider.id).sort()).toEqual([
      "deepseek",
      "google",
      "openai",
    ]);

    const openai = registry.get("openai");
    const deepseek = registry.get("deepseek");
    const google = registry.get("google");
    expect(openai?.hosts).toEqual([
      { protocol: "https:", host: "api.openai.com" },
    ]);
    expect(deepseek?.hosts).toEqual([
      { protocol: "https:", host: "api.deepseek.com" },
    ]);
    expect(google?.hosts).toEqual([
      { protocol: "https:", host: "translate.googleapis.com" },
    ]);
    expect(openai?.auth).toEqual({
      kind: "bearer",
      headerName: "Authorization",
    });
    expect(google?.auth).toEqual({ kind: "none" });
    expect(deepseek?.capabilities.promptVersion).toBe(
      "openai-compatible-subtitle-v1",
    );
    expect(google?.capabilities.promptVersion).toBe("google-free-v1");
    expect(OPENAI_BASE_URL).toBe("https://api.openai.com/v1");
    expect(DEEPSEEK_BASE_URL).toBe("https://api.deepseek.com/v1");
    expect(GOOGLE_FREE_BASE_URL).toBe("https://translate.googleapis.com");
  });

  it("rejects duplicate ids and malformed declarations", () => {
    const registry = new ProviderRegistry([createFakeProvider()]);
    expect(() => registry.register(createFakeProvider())).toThrow(TypeError);

    const emptyHosts: ProviderAdapter = {
      ...createFakeProvider({ id: "empty-hosts" }),
      hosts: [],
    };
    expect(() => registry.register(emptyHosts)).toThrow(TypeError);

    const wildcardHost: ProviderAdapter = {
      ...createFakeProvider({ id: "wildcard" }),
      hosts: [{ protocol: "https:", host: "*.example.test" }],
    };
    expect(() => registry.register(wildcardHost)).toThrow(TypeError);

    const invalidPrompt: ProviderAdapter = {
      ...createFakeProvider({ id: "bad-prompt" }),
      capabilities: {
        ...createFakeProvider().capabilities,
        promptVersion: "",
      },
    };
    expect(() => registry.register(invalidPrompt)).toThrow(TypeError);
  });

  it("normalizes concrete hosts and rejects wildcard or credentialed hosts", () => {
    expect(
      normalizeProviderHost({ protocol: "https:", host: "API.Example.Test" }),
    ).toEqual({ protocol: "https:", host: "api.example.test" });

    for (const host of [
      "",
      "*.example.test",
      "https://api.example.test",
      "user@api.example.test",
      "api.example.test/path",
    ]) {
      expect(() =>
        normalizeProviderHost({ protocol: "https:", host }),
      ).toThrow(TypeError);
    }
  });

  it("attaches the credential only in the declared header, never in the URL", () => {
    const registry = createBuiltinProviderRegistry();
    const { request } = registry.prepareRequest("openai", openAiInput, FAKE_KEY);

    expect(request.method).toBe("POST");
    expect(request.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(request.headers["Authorization"]).toBe(`Bearer ${FAKE_KEY}`);
    expect(request.url).not.toContain(FAKE_KEY);
    expect(request.headers["Content-Type"]).toBe("application/json");
    const body = JSON.parse(request.body ?? "{}") as {
      model: string;
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.model).toBe("gpt-4o-mini");
    expect(body.messages[0]?.role).toBe("system");
    expect(body.messages[0]?.content).toContain("zh-CN");
    expect(body.messages[1]).toEqual({ role: "user", content: "hello" });
  });

  it("rejects missing credentials, off-host endpoints, and header injection", () => {
    const registry = createBuiltinProviderRegistry();

    const missing = invocationError(() =>
      registry.prepareRequest("openai", openAiInput, null),
    );
    expect(missing.category).toBe("configuration");
    expect(missing.code).toBe("MISSING_CREDENTIAL");

    const offHost = invocationError(() =>
      registry.prepareRequest(
        "openai",
        { ...openAiInput, baseUrl: "https://evil.example.test/v1" },
        FAKE_KEY,
      ),
    );
    expect(offHost.category).toBe("configuration");
    expect(offHost.code).toBe("HOST_NOT_ALLOWED");

    const injected = invocationError(() =>
      registry.prepareRequest("openai", openAiInput, "key\r\nX-Injected: yes"),
    );
    expect(injected.category).toBe("configuration");
    expect(injected.code).toBe("INVALID_CREDENTIAL");
  });

  it("builds the Google free request without credentials in headers or URL", () => {
    const registry = createBuiltinProviderRegistry();
    const { request } = registry.prepareRequest(
      "google",
      {
        sourceText: "hello world",
        sourceLanguage: null,
        targetLanguage: "zh-CN",
        modelId: "google-free",
        baseUrl: GOOGLE_FREE_BASE_URL,
      },
      FAKE_KEY,
    );

    const url = new URL(request.url);
    expect(request.method).toBe("GET");
    expect(request.body).toBeNull();
    expect(url.origin + url.pathname).toBe(
      "https://translate.googleapis.com/translate_a/single",
    );
    expect(url.searchParams.get("client")).toBe("gtx");
    expect(url.searchParams.get("sl")).toBe("auto");
    expect(url.searchParams.get("tl")).toBe("zh-CN");
    expect(url.searchParams.get("q")).toBe("hello world");
    expect(request.url).not.toContain(FAKE_KEY);
    expect(Object.keys(request.headers)).toEqual(["Accept"]);
  });

  it("supports an exact-origin custom endpoint only when its protocol is allowed", () => {
    expect(() =>
      createAuthorizedOpenAiCompatibleProvider({
        id: "custom",
        displayNameKey: "provider.custom",
        baseUrl: "http://127.0.0.1:8080/v1",
      }),
    ).toThrow(TypeError);

    const custom = createAuthorizedOpenAiCompatibleProvider({
      id: "custom",
      displayNameKey: "provider.custom",
      baseUrl: "http://127.0.0.1:8080/v1",
      allowedProtocols: ["http:"],
    });
    const registry = new ProviderRegistry([custom]);
    expect(custom.hosts).toEqual([
      { protocol: "http:", host: "127.0.0.1", port: 8080 },
    ]);

    const allowed = registry.prepareRequest(
      "custom",
      {
        sourceText: "hello",
        sourceLanguage: "en",
        targetLanguage: "zh-CN",
        modelId: "local-model",
        baseUrl: "http://127.0.0.1:8080/v1",
      },
      FAKE_KEY,
    );
    expect(allowed.request.url).toBe(
      "http://127.0.0.1:8080/v1/chat/completions",
    );

    const offHost = invocationError(() =>
      registry.prepareRequest(
        "custom",
        {
          sourceText: "hello",
          sourceLanguage: "en",
          targetLanguage: "zh-CN",
          modelId: "local-model",
          baseUrl: "http://127.0.0.1:9090/v1",
        },
        FAKE_KEY,
      ),
    );
    expect(offHost.code).toBe("HOST_NOT_ALLOWED");
  });

  it("rejects templates with secret URL parameters or misplaced auth headers", () => {
    const adapter = createFakeProvider({
      id: "query-leak",
      authKind: "header",
      authHeaderName: "X-Api-Key",
    });
    const queryTemplate = {
      url: "https://api.example.test/translate?api_key=leaked",
      method: "POST" as const,
      headers: {},
      body: null,
    };
    const queryError = invocationError(() =>
      attachProviderAuth(adapter, queryTemplate, FAKE_KEY),
    );
    expect(queryError.code).toBe("URL_SECRET_FORBIDDEN");

    const headerTemplate = {
      url: "https://api.example.test/translate",
      method: "POST" as const,
      headers: { Authorization: "Bearer preexisting" },
      body: null,
    };
    const headerError = invocationError(() =>
      attachProviderAuth(adapter, headerTemplate, FAKE_KEY),
    );
    expect(headerError.code).toBe("AUTH_HEADER_NOT_ALLOWED");

    const request = attachProviderAuth(
      adapter,
      {
        url: "https://api.example.test/translate",
        method: "POST",
        headers: {},
        body: null,
      },
      FAKE_KEY,
    );
    expect(request.headers["X-Api-Key"]).toBe(FAKE_KEY);
    expect(request.headers["Authorization"]).toBeUndefined();
  });

  it("normalizes uppercase declared adapter hosts at registration", () => {
    const adapter = createFakeProvider({
      id: "uppercase-host",
      host: "API.Example.Test",
    });
    const registry = new ProviderRegistry([adapter]);

    expect(registry.get("uppercase-host")?.hosts).toEqual([
      { protocol: "https:", host: "api.example.test" },
    ]);
    const { request } = registry.prepareRequest(
      "uppercase-host",
      {
        ...openAiInput,
        baseUrl: "https://api.example.test",
      },
      FAKE_KEY,
    );
    expect(new URL(request.url).hostname).toBe("api.example.test");
  });

  it("drops unexpected auth headers for no-auth providers", () => {
    const adapter = createGoogleFreeProvider();
    const error = invocationError(() =>
      attachProviderAuth(
        adapter,
        {
          url: "https://translate.googleapis.com/translate_a/single",
          method: "GET",
          headers: { Authorization: "Bearer oops" },
          body: null,
        },
        FAKE_KEY,
      ),
    );
    expect(error.code).toBe("AUTH_HEADER_NOT_ALLOWED");
  });
});

describe("provider response validation", () => {
  it("parses OpenAI-compatible responses into plain text", () => {
    const openai = createBuiltinProviderRegistry().get("openai");
    expect(openai).toBeDefined();
    const context = { sourceText: "hello", targetLanguage: "zh-CN" };

    const ok = openai!.parseResponse(
      response(JSON.stringify({ choices: [{ message: { content: " 你好 " } }] })),
      context,
    );
    expect(ok).toEqual({ ok: true, translatedText: "你好" });

    const invalidJson = openai!.parseResponse(
      response("<html>not json</html>"),
      context,
    );
    expect(invalidJson.ok).toBe(false);
    if (!invalidJson.ok) {
      expect(invalidJson.error.code).toBe("OPENAI_INVALID_JSON");
    }

    const missing = openai!.parseResponse(
      response(JSON.stringify({ choices: [] })),
      context,
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe("OPENAI_MALFORMED_RESPONSE");
    }

    const empty = openai!.parseResponse(
      response(
        JSON.stringify({
          choices: [{ message: { content: "   " }, finish_reason: "length" }],
        }),
      ),
      context,
    );
    expect(empty.ok).toBe(false);
    if (!empty.ok) {
      expect(empty.error.code).toBe("OPENAI_EMPTY_RESPONSE");
      expect(empty.error.providerCode).toBe("length");
      expect(JSON.stringify(empty.error)).not.toContain("content");
    }
  });

  it("parses Google free responses and rejects malformed payloads", () => {
    const google = createGoogleFreeProvider();
    const context = { sourceText: "hello", targetLanguage: "zh-CN" };

    const ok = google.parseResponse(
      response(JSON.stringify([[["你", "hel"], ["好", "lo"]], null, "en"])),
      context,
    );
    expect(ok).toEqual({ ok: true, translatedText: "你好" });

    const invalidJson = google.parseResponse(response("not json"), context);
    expect(invalidJson.ok).toBe(false);
    if (!invalidJson.ok) {
      expect(invalidJson.error.code).toBe("GOOGLE_INVALID_JSON");
    }

    const malformed = google.parseResponse(response("{}"), context);
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) {
      expect(malformed.error.code).toBe("GOOGLE_MALFORMED_RESPONSE");
    }

    const empty = google.parseResponse(response("[[]]"), context);
    expect(empty.ok).toBe(false);
    if (!empty.ok) {
      expect(empty.error.code).toBe("GOOGLE_EMPTY_RESPONSE");
    }
  });

  it("rejects oversized raw provider bodies before JSON parsing", () => {
    const context = { sourceText: "hello", targetLanguage: "zh-CN" };
    const oversized = " ".repeat(MAX_TRANSLATION_SEGMENT_CHARS * 8 + 1);

    const openai = createBuiltinProviderRegistry().get("openai")!;
    const openaiResult = openai.parseResponse(response(oversized), context);
    expect(openaiResult.ok).toBe(false);
    if (!openaiResult.ok) {
      expect(openaiResult.error.code).toBe("OPENAI_RESPONSE_TOO_LARGE");
    }

    const google = createGoogleFreeProvider();
    const googleResult = google.parseResponse(response(oversized), context);
    expect(googleResult.ok).toBe(false);
    if (!googleResult.ok) {
      expect(googleResult.error.code).toBe("GOOGLE_RESPONSE_TOO_LARGE");
    }
  });
});
