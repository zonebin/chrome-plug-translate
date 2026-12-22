import { createTranslator } from "../../src/locales/index.mjs";
import { XArticleController, createDomArticleHost, createXTranslationPolicy, XDomTranslationRenderer } from "../../src/x/index.mjs";
import { FakeDocument, dispatch } from "../ui/fake-dom.mjs";

export class FakeMutationObserver {
  static instances = [];

  constructor(callback) {
    this.callback = callback;
    this.active = false;
    this.target = null;
    this.options = null;
    FakeMutationObserver.instances.push(this);
  }

  observe(target, options) {
    this.target = target;
    this.options = options;
    this.active = true;
  }

  disconnect() {
    this.active = false;
  }

  static emit(mutations) {
    for (const observer of FakeMutationObserver.instances) {
      if (observer.active) observer.callback(mutations);
    }
  }

  static reset() {
    for (const observer of FakeMutationObserver.instances) observer.disconnect();
    FakeMutationObserver.instances.length = 0;
  }

  static activeCount() {
    return FakeMutationObserver.instances.filter((observer) => observer.active).length;
  }
}

export function createArticleDocument(blocks = []) {
  const document = new FakeDocument();
  const article = document.createElement("article");
  article.setAttribute("data-testid", "twitterArticleRichTextView");
  document.body.append(article);
  for (const text of blocks) addBlock(document, article, text);
  return { document, article };
}

export function addBlock(document, article, text, className = "longform-unstyled") {
  const block = document.createElement("div");
  block.className = className;
  block.textContent = text;
  article.append(block);
  return block;
}

function abortError() {
  const error = new Error("Aborted");
  error.name = "AbortError";
  error.code = "ABORTED";
  return error;
}

export class FakeTranslationQueue {
  constructor() {
    this.calls = [];
  }

  translate = (request) => new Promise((resolve, reject) => {
    const call = {
      request,
      aborted: false,
      settled: false,
      resolve: (value) => {
        if (call.settled) return;
        call.settled = true;
        resolve(value);
      },
      reject: (error = Object.assign(new Error("failed"), { code: "TRANSLATION_FAILED" })) => {
        if (call.settled) return;
        call.settled = true;
        reject(error);
      }
    };
    this.calls.push(call);
    request.signal.addEventListener("abort", () => {
      call.aborted = true;
      call.reject(abortError());
    }, { once: true });
  });

  requestsFor(blockId) {
    return this.calls.filter((call) => call.request.blockId === blockId);
  }

  activeCalls() {
    return this.calls.filter((call) => !call.settled);
  }
}

export function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

export function createHarness(options = {}) {
  FakeMutationObserver.reset();
  const { document, article } = createArticleDocument(options.blocks ?? []);
  const translator = createTranslator(options.interfaceLanguage ?? "en");
  const labels = {
    pending: translator("x.translation.pending"),
    running: translator("x.translation.running"),
    failed: translator("x.translation.failed"),
    retry: translator("common.retry"),
    retryLabel: translator("x.translation.retry")
  };
  const host = createDomArticleHost({
    document,
    MutationObserverConstructor: FakeMutationObserver
  });
  const renderer = new XDomTranslationRenderer({
    document,
    labels,
    interfaceLanguage: translator.locale
  });
  const queue = options.queue ?? new FakeTranslationQueue();
  const policy = createXTranslationPolicy({
    maxConcurrent: options.maxConcurrent ?? 2,
    maxSourceLength: options.maxSourceLength ?? 2000,
    maxTranslationLength: options.maxTranslationLength ?? 2000,
    ...(options.maxRecords !== undefined ? { maxRecords: options.maxRecords } : {}),
    ...(options.maxQueueSize !== undefined ? { maxQueueSize: options.maxQueueSize } : {}),
    ...(options.maxStateBytes !== undefined ? { maxStateBytes: options.maxStateBytes } : {}),
    ...(options.overflowBehavior !== undefined ? { overflowBehavior: options.overflowBehavior } : {}),
    shouldTranslate: options.shouldTranslate ?? ((text) => !text.startsWith("skip"))
  });
  const diagnostics = [];
  const failureMap = {
    RATE_LIMITED: "Rate limited",
    RESPONSE_FORMAT_ERROR: "Invalid response",
    AUTH_FAILED: "Authentication failed"
  };
  const controller = new XArticleController({
    host,
    renderer,
    translate: queue.translate,
    policy,
    settings: {
      enabled: options.enabled ?? true,
      version: options.settingsVersion ?? "settings-v1",
      targetLanguage: options.targetLanguage ?? "zh"
    },
    describeFailure: ({ code }) => failureMap[code] ?? "Translation failed",
    onDiagnostic: (event) => diagnostics.push(event)
  });
  return { document, article, host, renderer, queue, policy, controller, diagnostics };
}

export function markerFor(document, blockId) {
  return document.querySelector(`[data-x-translate-for="${blockId}"]`);
}

export function click(element) {
  return dispatch(element, "click");
}

export function emitTextChange(target) {
  FakeMutationObserver.emit([{ type: "characterData", target, addedNodes: [], removedNodes: [] }]);
}
