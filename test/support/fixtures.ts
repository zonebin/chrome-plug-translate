import type {
  PageObservation,
  PublicSettings,
  RuntimeMessage,
} from "../../src/contracts/index.js";

export const FAKE_TEST_SECRET = "fixture-secret-not-a-real-key";
export const CONTENT_HASH = "a".repeat(64);
export const REVISION_HASH = "b".repeat(64);
export const CACHE_KEY = "c".repeat(64);
export const SOURCE_TEXT_HASH = "d".repeat(64);

export const fakeContentRef = Object.freeze({
  sourceKind: "fixture-site",
  sourceId: "item-42",
  contentVersion: "version-7",
  sourceHash: CONTENT_HASH,
});

export const fakeSettings: PublicSettings = {
  enabled: true,
  preferredProviderId: "preferred-provider",
  display: {
    fontSizePx: 21,
    originalColor: "#eeeeee",
    translationColor: "#999999",
    backgroundOpacity: 0.9,
    bottomOffsetPx: 8,
  },
  subtitles: {
    enabled: true,
    mode: "classic",
    showOriginal: true,
    showTranslation: true,
    targetLanguage: "en",
    sourceLanguage: null,
  },
  articles: {
    enabled: true,
    targetLanguage: "en",
  },
};

export const settingsCommitMessage = (): RuntimeMessage => ({
  protocolVersion: 1,
  messageId: "message-1",
  requestId: "message-1",
  type: "settings.commit",
  issuedAt: 1_000,
  payload: {
    expectedRevision: 3,
    patch: {
      subtitles: {
        enabled: false,
      },
    },
  },
});

export const credentialSetMessage = (): RuntimeMessage => ({
  protocolVersion: 1,
  messageId: "credential-message-1",
  requestId: "credential-message-1",
  type: "credential.set",
  issuedAt: 1_000,
  payload: {
    action: "set",
    credentialId: "fixture-provider",
    secret: FAKE_TEST_SECRET,
  },
});

export const translationRequestMessage = (): RuntimeMessage => ({
  protocolVersion: 1,
  messageId: "translation-message-1",
  requestId: "translation-message-1",
  type: "translation.request",
  issuedAt: 1_000,
  payload: {
    leaseId: "lease-1",
    jobId: "job-1",
    content: fakeContentRef,
    segmentId: "segment-1",
    sourceText: "A literal <script>alert('no')</script> subtitle.",
    targetLanguage: "en",
    settingsRevision: 3,
  },
});

export const translationResultMessage = (): RuntimeMessage => ({
  protocolVersion: 1,
  messageId: "translation-result-1",
  requestId: "translation-message-1",
  type: "translation.result",
  issuedAt: 1_200,
  payload: {
    leaseId: "lease-1",
    jobId: "job-1",
    content: fakeContentRef,
    segmentId: "segment-1",
    targetLanguage: "en",
    settingsRevision: 3,
    translatedText: "A purely textual result.",
    provider: {
      requestedProviderId: "preferred-provider",
      effectiveProviderId: "preferred-provider",
      fellBack: false,
      fallbackReason: null,
    },
  },
});

export const pageObservation = (): PageObservation => ({
  protocolVersion: 1,
  type: "subtitle.observation",
  messageId: "observation-1",
  requestId: "observation-request-1",
  sessionId: "session-1",
  sequence: 2,
  issuedAt: 1_000,
  content: fakeContentRef,
  sourceRevision: REVISION_HASH,
  cues: [
    {
      cueId: "cue-1",
      startMs: 0,
      endMs: 1_500,
      text: "Literal <img src=x onerror=alert(1)> text.",
    },
  ],
});
