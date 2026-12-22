import { BlockIdentityRegistry } from "./identity.mjs";
import { DEFAULT_X_BUDGETS } from "./policy.mjs";
import { normalizeSourceText, sourceContentVersion, validateSettingsSnapshot } from "./version.mjs";

const textEncoder = new TextEncoder();

function byteLength(value) {
  return typeof value === "string" && value ? textEncoder.encode(value).byteLength : 0;
}

function validateBudgetInteger(value, fallback, name) {
  const resolved = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(resolved) || resolved < 1) {
    throw new TypeError(`${name} must be a positive integer`);
  }
  return resolved;
}

function resolveBudgets(policy) {
  const overflowBehavior = policy.overflowBehavior === undefined
    ? DEFAULT_X_BUDGETS.overflowBehavior
    : policy.overflowBehavior;
  if (overflowBehavior !== "skip" && overflowBehavior !== "evict-oldest") {
    throw new TypeError('policy.overflowBehavior must be "skip" or "evict-oldest"');
  }
  return Object.freeze({
    maxRecords: validateBudgetInteger(policy.maxRecords, DEFAULT_X_BUDGETS.maxRecords, "policy.maxRecords"),
    maxQueueSize: validateBudgetInteger(policy.maxQueueSize, DEFAULT_X_BUDGETS.maxQueueSize, "policy.maxQueueSize"),
    maxStateBytes: validateBudgetInteger(policy.maxStateBytes, DEFAULT_X_BUDGETS.maxStateBytes, "policy.maxStateBytes"),
    overflowBehavior
  });
}

function safeErrorCode(error) {
  const code = typeof error?.code === "string" ? error.code : "";
  return /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : "TRANSLATION_FAILED";
}

function validateTranslationResult(result, policy) {
  if (!result || typeof result !== "object" || typeof result.text !== "string") {
    const error = new Error("Translation adapter returned an invalid result");
    error.code = "RESPONSE_FORMAT_ERROR";
    throw error;
  }
  if (!result.text.trim() || result.text.length > policy.maxTranslationLength) {
    const error = new Error("Translation adapter returned an invalid text length");
    error.code = "RESPONSE_FORMAT_ERROR";
    throw error;
  }
  return result.text;
}

export class XArticleController {
  constructor({
    host,
    renderer,
    translate,
    policy,
    settings,
    identityRegistry = new BlockIdentityRegistry(),
    scheduleMicrotask = queueMicrotask,
    describeFailure = () => "",
    onDiagnostic = () => {}
  }) {
    if (!host || typeof host.findContainer !== "function" || typeof host.observe !== "function") {
      throw new TypeError("A complete article host adapter is required");
    }
    if (!renderer || typeof renderer.mount !== "function") {
      throw new TypeError("A translation renderer is required");
    }
    if (typeof translate !== "function") throw new TypeError("translate must be a function");
    if (
      !policy
      || !Number.isSafeInteger(policy.maxConcurrent)
      || policy.maxConcurrent < 1
      || !Number.isSafeInteger(policy.maxSourceLength)
      || policy.maxSourceLength < 1
      || !Number.isSafeInteger(policy.maxTranslationLength)
      || policy.maxTranslationLength < 1
    ) {
      throw new TypeError("A validated translation policy is required");
    }
    if (typeof policy.shouldTranslate !== "function") {
      throw new TypeError("policy.shouldTranslate must be a function");
    }
    if (typeof scheduleMicrotask !== "function") {
      throw new TypeError("scheduleMicrotask must be a function");
    }

    this.host = host;
    this.renderer = renderer;
    this.translate = translate;
    this.policy = policy;
    this.budgets = resolveBudgets(policy);
    this.identityRegistry = identityRegistry;
    this.scheduleMicrotask = scheduleMicrotask;
    this.describeFailure = typeof describeFailure === "function" ? describeFailure : () => "";
    this.onDiagnostic = typeof onDiagnostic === "function" ? onDiagnostic : () => {};
    this.settings = validateSettingsSnapshot(settings);

    this.records = new Map();
    this.queue = [];
    this.stateBytes = 0;
    this.activeJobs = 0;
    this.requestSequence = 0;
    this.sessionGeneration = 0;
    this.started = false;
    this.suspended = false;
    this.destroyed = false;
    this.container = null;
    this.observer = null;
    this.pendingMutations = [];
    this.mutationScheduled = false;
    this.pendingViewRepair = false;
    this.lastUnavailable = "";
  }

  start() {
    if (this.destroyed) throw new Error("The controller has been destroyed");
    if (this.started) return;
    this.started = true;
    this.#connectAndScan();
  }

  suspend() {
    if (this.destroyed || this.suspended) return;
    this.suspended = true;
    this.#disconnectObserver();
    this.#cancelQueuedAndRunning();
    this.#resetIncompleteRecords();
  }

  resume() {
    if (this.destroyed || !this.suspended) return;
    this.suspended = false;
    if (this.started && this.settings.enabled) this.#connectAndScan();
  }

  setSettings(settings) {
    const next = validateSettingsSnapshot(settings);
    const unchanged = next.enabled === this.settings.enabled
      && next.version === this.settings.version
      && next.targetLanguage === this.settings.targetLanguage;
    if (unchanged) return;
    const behaviorChanged = next.enabled !== this.settings.enabled
      || next.targetLanguage !== this.settings.targetLanguage;
    if (behaviorChanged && next.version === this.settings.version) {
      throw new TypeError("A settings behavior change requires a new settings.version");
    }
    this.#changeSettings(next);
  }

  #changeSettings(next) {
    this.#cancelAll({ removeViews: true });
    this.#clearRecords();
    this.settings = next;
    this.#disconnectObserver();
    this.container = null;
    if (this.started && !this.suspended && this.settings.enabled) this.#connectAndScan();
  }

  refresh() {
    if (this.destroyed || !this.started || this.suspended || !this.settings.enabled) return;
    this.#connectAndScan();
  }

  navigate() {
    if (this.destroyed || !this.started) return;
    this.sessionGeneration += 1;
    this.#cancelAll({ removeViews: true });
    this.#clearRecords();
    this.#disconnectObserver();
    this.container = null;
    if (!this.suspended && this.settings.enabled) this.#connectAndScan();
  }

  retry(blockId, expected = {}) {
    if (this.destroyed || !this.started || this.suspended || !this.settings.enabled) return false;
    if (!expected || typeof expected !== "object") expected = {};
    const record = this.records.get(blockId);
    if (!record || record.state !== "failed") return false;
    if (expected.sourceVersion !== undefined && expected.sourceVersion !== record.sourceVersion) {
      this.#reconcileBlock(record.block);
      this.#pump();
      return false;
    }
    if (expected.settingsVersion !== undefined && expected.settingsVersion !== record.settingsVersion) {
      this.refresh();
      return false;
    }
    if (!this.host.isBlockConnected(record.block) || !this.host.isInArticle(record.block, this.container)) {
      this.#removeRecord(record);
      return false;
    }
    const currentText = normalizeSourceText(this.host.readText(record.block));
    if (sourceContentVersion(currentText) !== record.sourceVersion) {
      this.#reconcileBlock(record.block);
      this.#pump();
      return false;
    }
    record.state = "idle";
    if (!this.#enqueue(record)) {
      record.state = "failed";
      return false;
    }
    record.failureText = "";
    record.errorCode = "";
    this.#setRecordBytes(record, byteLength(record.sourceText));
    this.#destroyView(record);
    this.#pump();
    return true;
  }

  getBudgetState() {
    this.#compactQueue();
    return Object.freeze({
      records: this.records.size,
      queue: this.queue.length,
      bytes: this.stateBytes,
      limits: this.budgets
    });
  }

  getSnapshot() {
    return Array.from(this.records.values(), (record) => ({
      blockId: record.blockId,
      sourceVersion: record.sourceVersion,
      settingsVersion: record.settingsVersion,
      targetLanguage: record.targetLanguage,
      state: record.state,
      translatedText: record.translatedText,
      failureText: record.failureText,
      errorCode: record.errorCode
    }));
  }

  destroy() {
    if (this.destroyed) return;
    this.sessionGeneration += 1;
    this.#cancelAll({ removeViews: true });
    this.#clearRecords();
    this.#disconnectObserver();
    this.pendingMutations.length = 0;
    this.pendingViewRepair = false;
    this.container = null;
    this.started = false;
    this.destroyed = true;
  }

  #connectAndScan() {
    if (this.destroyed || this.suspended || !this.settings.enabled) return;
    let container;
    try {
      container = this.host.findContainer();
    } catch {
      this.#handleUnavailable("container-query-failed");
      return;
    }
    if (!container) {
      this.#handleUnavailable("article-not-found");
      return;
    }
    if (container !== this.container || !this.observer) {
      this.#disconnectObserver();
      this.container = container;
      this.observer = this.host.observe(container, (mutations) => this.#onMutations(mutations));
    }
    this.lastUnavailable = "";
    this.#scan();
  }

  #scan() {
    if (!this.container || !this.host.isContainerConnected(this.container)) {
      this.#handleUnavailable("container-disconnected");
      return;
    }
    const result = this.host.queryBlocks(this.container);
    if (!result.ok) {
      this.#handleUnavailable(result.reason || "block-query-failed");
      return;
    }

    const liveIds = new Set();
    for (const block of result.blocks) {
      const blockId = this.identityRegistry.idFor(block);
      liveIds.add(blockId);
      this.#reconcileBlock(block);
    }
    for (const record of Array.from(this.records.values())) {
      if (!liveIds.has(record.blockId)) this.#removeRecord(record);
    }
    for (const record of Array.from(this.records.values())) {
      this.#repairView(record, { restoreDetached: false });
    }
    this.#pump();
  }

  #reconcileBlock(block) {
    if (!block || !this.host.isInArticle(block, this.container)) {
      const id = block ? this.identityRegistry.idFor(block) : "";
      const existing = this.records.get(id);
      if (existing) this.#removeRecord(existing);
      return;
    }

    const blockId = this.identityRegistry.idFor(block);
    let record = this.records.get(blockId);
    if (!this.host.isEligible(block)) {
      if (record) this.#removeRecord(record);
      return;
    }

    const text = normalizeSourceText(this.host.readText(block));
    if (!text || text.length > this.policy.maxSourceLength) {
      if (record) this.#removeRecord(record);
      return;
    }

    let shouldTranslate = false;
    try {
      shouldTranslate = Boolean(this.policy.shouldTranslate(text, {
        blockId,
        sourceVersion: sourceContentVersion(text)
      }));
    } catch {
      this.#diagnostic("POLICY_EVALUATION_FAILED");
      if (record) this.#removeRecord(record);
      return;
    }
    if (!shouldTranslate) {
      if (record) this.#removeRecord(record);
      return;
    }

    const sourceVersion = sourceContentVersion(text);
    if (
      record
      && record.sourceVersion === sourceVersion
      && record.settingsVersion === this.settings.version
      && record.targetLanguage === this.settings.targetLanguage
    ) {
      if (record.state === "idle") this.#enqueue(record);
      else if (
        (record.state === "translated" || record.state === "failed")
        && (!record.view || !record.view.element?.isConnected)
      ) {
        record.view = null;
        this.#render(record);
      }
      return;
    }

    const sourceBytes = byteLength(text);
    const isNewRecord = !record;
    if (!record) {
      if (
        this.records.size + 1 > this.budgets.maxRecords
        || this.stateBytes + sourceBytes > this.budgets.maxStateBytes
      ) {
        const reason = this.records.size + 1 > this.budgets.maxRecords ? "record-limit" : "byte-limit";
        const madeRoom = this.#evictForBudget({
          incomingRecords: 1,
          incomingBytes: sourceBytes,
          reason
        });
        if (!madeRoom) {
          this.#diagnostic("X_BUDGET_EXCEEDED", reason);
          return;
        }
      }
      record = {
        blockId,
        block,
        sourceText: text,
        sourceVersion,
        settingsVersion: this.settings.version,
        targetLanguage: this.settings.targetLanguage,
        state: "idle",
        translatedText: "",
        failureText: "",
        errorCode: "",
        stateBytes: 0,
        job: null,
        view: null,
        queueRevision: 0
      };
      this.records.set(blockId, record);
      this.#setRecordBytes(record, sourceBytes);
    } else {
      const neededDelta = sourceBytes - record.stateBytes;
      if (this.stateBytes + neededDelta > this.budgets.maxStateBytes) {
        const madeRoom = this.#evictForBudget({
          incomingRecords: 0,
          incomingBytes: neededDelta,
          excludeRecord: record,
          reason: "byte-limit"
        });
        if (!madeRoom) {
          this.#diagnostic("X_BUDGET_EXCEEDED", "byte-limit");
          this.#removeRecord(record);
          return;
        }
      }
      this.#cancelJob(record);
      this.#destroyView(record);
      record.block = block;
      record.sourceText = text;
      record.sourceVersion = sourceVersion;
      record.settingsVersion = this.settings.version;
      record.targetLanguage = this.settings.targetLanguage;
      record.state = "idle";
      record.translatedText = "";
      record.failureText = "";
      record.errorCode = "";
      record.queueRevision += 1;
      this.#setRecordBytes(record, sourceBytes);
    }
    if (!this.#enqueue(record) && isNewRecord) {
      this.#removeRecord(record);
    }
  }

  #enqueue(record) {
    if (record.state !== "idle" || record.job) return true;
    if (this.queue.length >= this.budgets.maxQueueSize) {
      this.#compactQueue();
    }
    if (this.queue.length >= this.budgets.maxQueueSize) {
      if (this.budgets.overflowBehavior === "evict-oldest") {
        const oldest = this.queue.shift();
        const oldestRecord = oldest ? this.records.get(oldest.blockId) : null;
        if (oldestRecord && oldestRecord !== record) {
          this.#diagnostic("X_BUDGET_EVICTED", "queue-limit");
          this.#removeRecord(oldestRecord);
        }
      }
      if (this.queue.length >= this.budgets.maxQueueSize) {
        this.#diagnostic("X_BUDGET_EXCEEDED", "queue-limit");
        return false;
      }
    }
    record.state = "queued";
    record.queueRevision += 1;
    const revision = record.queueRevision;
    this.queue.push({ blockId: record.blockId, revision });
    return true;
  }

  #compactQueue() {
    if (!this.queue.length) return;
    const next = [];
    for (const item of this.queue) {
      const record = this.records.get(item.blockId);
      if (record && record.queueRevision === item.revision && record.state === "queued") {
        next.push(item);
      }
    }
    this.queue = next;
  }

  #setRecordBytes(record, nextBytes) {
    const safeBytes = Math.max(0, nextBytes);
    this.stateBytes = Math.max(0, this.stateBytes - record.stateBytes + safeBytes);
    record.stateBytes = safeBytes;
  }

  #clearRecords() {
    this.records.clear();
    this.queue.length = 0;
    this.stateBytes = 0;
  }

  #evictForBudget({
    incomingRecords = 0,
    incomingBytes = 0,
    excludeRecord = null,
    reason = "record-limit"
  } = {}) {
    if (this.budgets.overflowBehavior !== "evict-oldest") return false;
    const needsSpace = () => (
      this.records.size + incomingRecords > this.budgets.maxRecords
      || this.stateBytes + incomingBytes > this.budgets.maxStateBytes
    );
    if (!needsSpace()) return true;

    let evicted = false;
    const evictPass = (allowQueued, allowRunning) => {
      for (const candidate of Array.from(this.records.values())) {
        if (!needsSpace()) break;
        if (candidate === excludeRecord) continue;
        if (!allowRunning && candidate.state === "running") continue;
        if (!allowQueued && candidate.state === "queued") continue;
        this.#removeRecord(candidate);
        evicted = true;
      }
    };

    // Prefer evicting settled/inactive records before interrupting queued or running jobs.
    evictPass(false, false);
    if (needsSpace()) evictPass(true, false);
    if (needsSpace()) evictPass(true, true);

    if (evicted) {
      this.#compactQueue();
      this.#diagnostic("X_BUDGET_EVICTED", reason);
    }
    return !needsSpace();
  }

  #pump() {
    if (this.destroyed || this.suspended || !this.settings.enabled) return;
    while (this.activeJobs < this.policy.maxConcurrent && this.queue.length) {
      const item = this.queue.shift();
      const record = this.records.get(item.blockId);
      if (!record || record.queueRevision !== item.revision || record.state !== "queued") continue;
      if (
        !this.host.isBlockConnected(record.block)
        || !this.host.isInArticle(record.block, this.container)
      ) {
        this.#removeRecord(record);
        continue;
      }
      this.#startJob(record);
    }
  }

  #startJob(record) {
    const abortController = new AbortController();
    const job = {
      id: `${this.sessionGeneration}:${++this.requestSequence}`,
      abortController,
      record,
      sourceVersion: record.sourceVersion,
      settingsVersion: record.settingsVersion,
      targetLanguage: record.targetLanguage,
      sessionGeneration: this.sessionGeneration,
      finished: false
    };
    record.job = job;
    record.state = "running";
    this.activeJobs += 1;
    this.#render(record);

    const request = Object.freeze({
      requestId: job.id,
      blockId: record.blockId,
      sourceVersion: record.sourceVersion,
      settingsVersion: record.settingsVersion,
      targetLanguage: record.targetLanguage,
      text: record.sourceText,
      signal: abortController.signal
    });

    let pending;
    try {
      pending = Promise.resolve(this.translate(request));
    } catch (error) {
      pending = Promise.reject(error);
    }
    pending.then(
      (result) => this.#onTranslated(job, result),
      (error) => this.#onFailed(job, error)
    );
  }

  #onTranslated(job, result) {
    if (!this.#jobIsCurrent(job)) {
      this.#finishJob(job);
      return;
    }
    let translatedText;
    try {
      translatedText = validateTranslationResult(result, this.policy);
    } catch (error) {
      this.#onFailed(job, error);
      return;
    }
    const record = job.record;
    const nextBytes = byteLength(record.sourceText) + byteLength(translatedText);
    const delta = nextBytes - record.stateBytes;
    if (this.stateBytes + delta > this.budgets.maxStateBytes) {
      const madeRoom = this.#evictForBudget({
        incomingRecords: 0,
        incomingBytes: delta,
        excludeRecord: record,
        reason: "byte-limit"
      });
      if (!madeRoom) {
        this.#diagnostic("X_BUDGET_EXCEEDED", "byte-limit");
        const error = new Error("Translation state exceeded byte budget");
        error.code = "STATE_BUDGET_EXCEEDED";
        this.#onFailed(job, error);
        return;
      }
    }
    record.job = null;
    record.state = "translated";
    record.translatedText = translatedText;
    record.failureText = "";
    record.errorCode = "";
    this.#setRecordBytes(record, nextBytes);
    this.#render(record);
    this.#finishJob(job);
    this.#pump();
  }

  #onFailed(job, error) {
    if (!this.#jobIsCurrent(job)) {
      this.#finishJob(job);
      return;
    }
    const record = job.record;
    const errorCode = safeErrorCode(error);
    let failureText = "";
    try {
      failureText = String(this.describeFailure({ code: errorCode }) ?? "");
    } catch {
      failureText = "";
    }
    let nextBytes = byteLength(record.sourceText) + byteLength(failureText);
    const delta = nextBytes - record.stateBytes;
    if (this.stateBytes + delta > this.budgets.maxStateBytes) {
      const madeRoom = this.#evictForBudget({
        incomingRecords: 0,
        incomingBytes: delta,
        excludeRecord: record,
        reason: "byte-limit"
      });
      if (!madeRoom) {
        if (errorCode !== "STATE_BUDGET_EXCEEDED") {
          this.#diagnostic("X_BUDGET_EXCEEDED", "byte-limit");
        }
        failureText = "";
        nextBytes = byteLength(record.sourceText);
      }
    }
    record.job = null;
    record.state = "failed";
    record.translatedText = "";
    record.failureText = failureText;
    record.errorCode = errorCode;
    this.#setRecordBytes(record, nextBytes);
    this.#render(record);
    this.#finishJob(job);
    this.#pump();
  }

  #jobIsCurrent(job) {
    const record = job.record;
    return !this.destroyed
      && !this.suspended
      && this.settings.enabled
      && job.sessionGeneration === this.sessionGeneration
      && job.settingsVersion === this.settings.version
      && job.targetLanguage === this.settings.targetLanguage
      && this.records.get(job.record.blockId) === record
      && record.job === job
      && record.sourceVersion === job.sourceVersion
      && !job.abortController.signal.aborted
      && this.host.isBlockConnected(record.block)
      && this.host.isInArticle(record.block, this.container);
  }

  #render(record) {
    if (record.state === "queued" || record.state === "idle") return;
    try {
      if (!record.view) {
        record.view = this.renderer.mount({
          block: record.block,
          blockId: record.blockId,
          sourceVersion: record.sourceVersion,
          settingsVersion: record.settingsVersion,
          targetLanguage: record.targetLanguage,
          onRetry: (expected) => this.retry(record.blockId, expected)
        });
      }
      record.view.update({
        state: record.state,
        translatedText: record.translatedText,
        failureText: record.failureText
      });
    } catch {
      try {
        record.view?.destroy();
      } catch {
        // A host DOM replacement must not turn into an extension crash.
      }
      record.view = null;
      this.#diagnostic("X_RENDER_FAILED");
    }
  }

  #destroyView(record) {
    if (!record.view) return;
    try {
      record.view.destroy();
    } catch {
      this.#diagnostic("X_RENDER_FAILED");
    }
    record.view = null;
  }

  #cancelJob(record) {
    const job = record.job;
    if (!job) return;
    job.abortController.abort();
    record.job = null;
    this.#finishJob(job);
  }

  #finishJob(job) {
    if (job.finished) return;
    job.finished = true;
    this.activeJobs = Math.max(0, this.activeJobs - 1);
  }

  #cancelQueuedAndRunning() {
    for (const record of this.records.values()) {
      record.queueRevision += 1;
      this.#cancelJob(record);
    }
    this.queue.length = 0;
  }

  #resetIncompleteRecords() {
    for (const record of this.records.values()) {
      if (record.state === "running" || record.state === "queued" || record.state === "idle") {
        record.state = "idle";
        record.translatedText = "";
        record.failureText = "";
        record.errorCode = "";
        this.#setRecordBytes(record, byteLength(record.sourceText));
        this.#destroyView(record);
      }
    }
  }

  #cancelAll({ removeViews }) {
    for (const record of this.records.values()) {
      record.queueRevision += 1;
      this.#cancelJob(record);
      if (removeViews) this.#destroyView(record);
    }
    this.queue.length = 0;
  }

  #removeRecord(record) {
    if (!record) return;
    record.queueRevision += 1;
    this.#cancelJob(record);
    this.#destroyView(record);
    this.#setRecordBytes(record, 0);
    this.records.delete(record.blockId);
  }

  #onMutations(mutations) {
    if (this.destroyed || this.suspended || !this.settings.enabled) return;
    for (const mutation of mutations) {
      if (!this.host.isOwnedMutation(mutation)) {
        this.pendingMutations.push(mutation);
        continue;
      }
      const removedOwned = [...(mutation.removedNodes ?? [])]
        .some((node) => node?.getAttribute?.("data-x-translate-owned") === "true");
      if (removedOwned) this.pendingViewRepair = true;
    }
    if ((!this.pendingMutations.length && !this.pendingViewRepair) || this.mutationScheduled) return;
    this.mutationScheduled = true;
    this.scheduleMicrotask(() => this.#processMutations());
  }

  #processMutations() {
    this.mutationScheduled = false;
    const mutations = this.pendingMutations.splice(0);
    const needsViewRepair = this.pendingViewRepair;
    this.pendingViewRepair = false;
    if ((!mutations.length && !needsViewRepair) || this.destroyed || this.suspended || !this.settings.enabled) return;
    if (!this.container || !this.host.isContainerConnected(this.container)) {
      this.#handleUnavailable("container-disconnected");
      return;
    }

    const blocks = new Set();
    for (const mutation of mutations) {
      const closest = this.host.closestBlock(mutation.target, this.container);
      if (closest) blocks.add(closest);
      for (const node of [...(mutation.addedNodes ?? []), ...(mutation.removedNodes ?? [])]) {
        const result = this.host.blocksWithin(node, this.container);
        if (!result.ok) {
          this.#handleUnavailable(result.reason || "block-query-failed");
          return;
        }
        for (const block of result.blocks) blocks.add(block);
      }
    }

    for (const block of blocks) {
      this.#reconcileBlock(block);
    }
    for (const record of Array.from(this.records.values())) {
      if (
        !this.host.isBlockConnected(record.block)
        || !this.host.isInArticle(record.block, this.container)
      ) {
        this.#removeRecord(record);
      }
    }
    const restoreDetached = needsViewRepair || mutations.length === 0;
    for (const record of Array.from(this.records.values())) {
      this.#repairView(record, { restoreDetached });
    }
    this.#pump();
  }

  #repairView(record, { restoreDetached = false } = {}) {
    if (!record) return;
    if (record.state !== "running" && record.state !== "translated" && record.state !== "failed") return;
    const block = record.block;
    if (!this.host.isBlockConnected(block) || !this.host.isInArticle(block, this.container)) {
      this.#removeRecord(record);
      return;
    }
    const element = record.view?.element;
    if (!element || !element.isConnected) {
      if (restoreDetached && (record.state === "translated" || record.state === "failed")) {
        record.view = null;
        this.#render(record);
      }
      return;
    }
    if (element.parentNode === block.parentNode && element.previousElementSibling === block) {
      return;
    }
    try {
      if (typeof block.after === "function") {
        block.after(element);
      } else if (block.parentNode && typeof block.parentNode.insertBefore === "function") {
        block.parentNode.insertBefore(element, block.nextSibling ?? null);
      } else {
        this.#destroyView(record);
        this.#render(record);
      }
    } catch {
      this.#destroyView(record);
      this.#render(record);
    }
  }

  #handleUnavailable(reason) {
    if (this.lastUnavailable !== reason) {
      this.lastUnavailable = reason;
      this.#diagnostic(reason === "article-not-found" ? "X_ARTICLE_NOT_FOUND" : "X_HOST_UNAVAILABLE", reason);
    }
    if (this.records.size || this.queue.length) {
      this.#cancelAll({ removeViews: true });
      this.#clearRecords();
    }
    this.#disconnectObserver();
    this.container = null;
  }

  #disconnectObserver() {
    if (!this.observer) return;
    this.observer.disconnect();
    this.observer = null;
  }

  #diagnostic(code, reason = "") {
    try {
      this.onDiagnostic(Object.freeze({ code, reason: String(reason || "") }));
    } catch {
      // Diagnostics are observational and must not break article translation.
    }
  }
}
