import { createSubtitleBatchGate } from '../source/batch-gate.mjs';
import {
  CUE_RECORD_OVERHEAD_BYTES,
  codePointLength,
  isRecord,
  utf8ByteLength
} from '../source/validation.mjs';
import {
  decidePlayback,
  selectTranslationIndices
} from '../scheduling/decide.mjs';
import { isSubtitleMode } from './policy.mjs';
import {
  buildSubtitleDocument,
  findActiveSentence,
  findWordState,
  isWithinHold
} from './timeline.mjs';

const WORK_PROTOCOL_VERSION = 1;
const TRANSLATION_EDGE_PADDING = 24;

function createAbortError() {
  const error = new Error('aborted');
  error.name = 'AbortError';
  error.code = 'aborted';
  return error;
}

function safeErrorCode(value, fallback) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(value)
    ? value
    : fallback;
}

function sameTranslation(left, right) {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.status === right.status &&
    left.text === right.text &&
    left.errorCode === right.errorCode
  );
}

function sameState(left, right) {
  if (!left || !right) return false;
  for (const key of Object.keys(right)) {
    if (key === 'translation') {
      if (!sameTranslation(left.translation, right.translation)) return false;
    } else if (left[key] !== right[key]) {
      return false;
    }
  }
  return true;
}

function freezeTranslation(status, text, errorCode) {
  return Object.freeze({ status, text, errorCode });
}

function freezeCommand(name, payload) {
  return Object.freeze({
    type: 'command',
    name,
    payload: payload === undefined ? undefined : Object.freeze({ ...payload })
  });
}

function sameToken(expected, actual) {
  if (!isRecord(actual)) return false;
  for (const key of Object.keys(expected)) {
    if (expected[key] !== actual[key]) return false;
  }
  return true;
}

function assertNonNegativeVersion(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
}

export function createSubtitleCore(options) {
  if (!isRecord(options)) throw new TypeError('options must be an object');
  const { policy, clock } = options;
  if (!policy || !policy.limits) throw new TypeError('policy is required');
  if (!clock || typeof clock.now !== 'function') {
    throw new TypeError('clock.now is required');
  }

  const instanceId = options.instanceId === undefined
    ? 'subtitle-core'
    : String(options.instanceId);
  if (!instanceId || instanceId.length > 128) {
    throw new RangeError('instanceId must be a non-empty string up to 128 characters');
  }
  const idFactory = options.idFactory || ((prefix, counter) => `${instanceId}:${prefix}:${counter}`);
  if (typeof idFactory !== 'function') throw new TypeError('idFactory must be a function');

  let listeners = new Set();
  const eventQueue = [];
  let dispatching = false;
  let destroyed = false;

  let sessionCounter = 0;
  let requestCounter = 0;
  let sessionId;
  let sessionVersion;

  let contentId = options.contentId === undefined ? null : options.contentId;
  let contentVersion = options.contentVersion === undefined ? null : options.contentVersion;
  let settingsVersion = options.settingsVersion === undefined ? 0 : options.settingsVersion;
  let translationVersion = options.translationVersion === undefined
    ? 0
    : options.translationVersion;
  let mode = options.mode === undefined ? 'off' : options.mode;
  let enabled = options.enabled === undefined ? mode !== 'off' : options.enabled;
  let visible = options.visible === undefined ? true : options.visible;

  assertNonNegativeVersion(settingsVersion, 'settingsVersion');
  assertNonNegativeVersion(translationVersion, 'translationVersion');
  if (!isSubtitleMode(mode)) throw new TypeError('mode is invalid');
  if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean');
  if (typeof visible !== 'boolean') throw new TypeError('visible must be a boolean');

  const controls = {
    autoPause: options.autoPause === true,
    repeat: {
      enabled: Boolean(options.repeatEnabled),
      index: Number.isSafeInteger(options.repeatIndex) ? options.repeatIndex : null
    }
  };

  let loadGeneration = 0;
  let workGeneration = 0;
  let loadToken = null;
  let loadAbortController = null;
  let loadStatus = 'idle';
  let loadDetail = null;

  let document = null;
  let documentVersion = 0;
  let cueBytes = 0;
  let activeIndex = -1;
  let withinWindow = false;
  let activeWordIndex = null;

  const translations = new Map();
  const pendingTranslations = new Map();
  const failures = new Map();
  let translationBytes = 0;

  let playbackMemory = {
    lastTime: null,
    lastIndex: null,
    pausedKey: null
  };
  let lastPlayback = {
    currentTime: 0,
    paused: true,
    hasReport: false
  };

  function now() {
    const value = clock.now();
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new RangeError('clock.now() must return a finite number');
    }
    return value;
  }

  function nextId(prefix) {
    requestCounter += 1;
    const id = idFactory(prefix, requestCounter);
    if (typeof id !== 'string' || !id || id.length > 256) {
      throw new RangeError('idFactory must return a non-empty string up to 256 characters');
    }
    return id;
  }

  function resetSessionIdentity() {
    sessionCounter += 1;
    sessionVersion = sessionCounter;
    sessionId = nextId('session');
  }

  function validateContentPair(nextContentId, nextContentVersion) {
    if (nextContentId === null && nextContentVersion === null) return true;
    if (typeof nextContentId !== 'string' || !nextContentId.trim()) return false;
    if (typeof nextContentVersion !== 'string' || !nextContentVersion.trim()) return false;
    if (
      codePointLength(nextContentId) > policy.limits.maxIdentityChars ||
      codePointLength(nextContentVersion) > policy.limits.maxIdentityChars
    ) {
      return false;
    }
    return true;
  }

  if (!validateContentPair(contentId, contentVersion)) {
    throw new TypeError('contentId and contentVersion must be a valid pair');
  }

  resetSessionIdentity();

  function isOperational() {
    return !destroyed && enabled && mode !== 'off';
  }

  function hasContent() {
    return typeof contentId === 'string' && typeof contentVersion === 'string';
  }

  function effectiveStatus() {
    if (destroyed) return 'destroyed';
    if (!enabled || mode === 'off') return 'disabled';
    if (!visible) return 'hidden';
    return loadStatus;
  }

  function currentActiveSentence() {
    if (!document || activeIndex < 0 || activeIndex >= document.sentences.length) return null;
    return document.sentences[activeIndex];
  }

  function activeTranslationState(sentence) {
    if (!sentence) return null;
    const ready = translations.get(sentence.key);
    if (ready) return freezeTranslation('ready', ready.text, null);
    for (const pending of pendingTranslations.values()) {
      if (pending.key === sentence.key) return freezeTranslation('pending', null, null);
    }
    const failure = failures.get(sentence.key);
    if (failure) return freezeTranslation('failed', null, failure.errorCode);
    return freezeTranslation('missing', null, null);
  }

  function buildStateCandidate() {
    const sentence = currentActiveSentence();
    return {
      sessionId,
      sessionVersion,
      contentId,
      contentVersion,
      settingsVersion,
      translationVersion,
      mode,
      enabled,
      visible,
      paused: lastPlayback.paused,
      status: effectiveStatus(),
      statusDetail: loadDetail,
      documentVersion,
      sentenceCount: document ? document.sentences.length : 0,
      activeIndex: sentence ? activeIndex : -1,
      activeKey: sentence ? sentence.key : null,
      activeWordIndex: sentence && withinWindow ? activeWordIndex : null,
      withinWindow: Boolean(sentence && withinWindow),
      autoPause: controls.autoPause,
      repeatEnabled: controls.repeat.enabled,
      repeatIndex: controls.repeat.index,
      pendingTranslationCount: pendingTranslations.size,
      failedTranslationCount: failures.size,
      translation: activeTranslationState(sentence),
      suppressNativeCaptions: Boolean(
        isOperational() &&
        visible &&
        document &&
        document.sentences.length > 0 &&
        loadStatus === 'ready'
      )
    };
  }

  let state = Object.freeze({
    ...buildStateCandidate(),
    revision: 0,
    updatedAt: now()
  });

  function dispatch(events) {
    for (const event of events) {
      if (event) eventQueue.push(event);
    }
    if (dispatching) return;

    dispatching = true;
    try {
      while (eventQueue.length) {
        const event = eventQueue.shift();
        for (const listener of Array.from(listeners)) {
          try {
            listener(event);
          } catch (error) {
            if (typeof options.onListenerError === 'function') {
              options.onListenerError(error);
            }
          }
        }
      }
    } finally {
      dispatching = false;
    }
  }

  function commitState() {
    if (destroyed) return null;
    const candidate = buildStateCandidate();
    if (sameState(state, candidate)) return null;
    state = Object.freeze({
      ...candidate,
      revision: state.revision + 1,
      updatedAt: now()
    });
    return Object.freeze({ type: 'state', state });
  }

  function abortLoad() {
    loadGeneration += 1;
    loadToken = null;
    if (loadAbortController) {
      loadAbortController.abort();
      loadAbortController = null;
    }
  }

  function cancelPendingTranslations(reason) {
    if (!pendingTranslations.size) return [];
    const requestIds = Array.from(pendingTranslations.keys());
    pendingTranslations.clear();
    return [
      freezeCommand('translation-cancel', {
        requestIds,
        reason
      })
    ];
  }

  function clearDocumentState() {
    document = null;
    cueBytes = 0;
    documentVersion += 1;
    activeIndex = -1;
    withinWindow = false;
    activeWordIndex = null;
    translations.clear();
    translationBytes = 0;
    pendingTranslations.clear();
    failures.clear();
    playbackMemory = {
      lastTime: null,
      lastIndex: null,
      pausedKey: null
    };
    controls.repeat.index = null;
    loadStatus = 'idle';
    loadDetail = null;
  }

  function evaluateDocumentPosition() {
    if (!document) {
      activeIndex = -1;
      withinWindow = false;
      activeWordIndex = null;
      playbackMemory = {
        lastTime: null,
        lastIndex: null,
        pausedKey: null
      };
      return;
    }

    const time = lastPlayback.currentTime;
    activeIndex = findActiveSentence(document.sentences, time);
    const sentence = activeIndex >= 0 ? document.sentences[activeIndex] : null;
    withinWindow = isWithinHold(sentence, time, policy.playback.holdAfterEndSeconds);
    activeWordIndex = mode === 'learning' && withinWindow && sentence
      ? (findWordState(sentence, time)?.index ?? null)
      : null;
    playbackMemory = {
      lastTime: null,
      lastIndex: activeIndex >= 0 ? activeIndex : null,
      pausedKey: null
    };
  }

  function isLoadCurrent(token) {
    return Boolean(
      !destroyed &&
      isOperational() &&
      visible &&
      token &&
      loadToken &&
      token.requestId === loadToken.requestId &&
      token.sessionId === sessionId &&
      token.sessionVersion === sessionVersion &&
      token.contentId === contentId &&
      token.contentVersion === contentVersion &&
      token.loadGeneration === loadGeneration
    );
  }

  function isWorkCurrent(token) {
    return Boolean(
      !destroyed &&
      isOperational() &&
      visible &&
      token &&
      token.protocolVersion === WORK_PROTOCOL_VERSION &&
      token.sessionId === sessionId &&
      token.sessionVersion === sessionVersion &&
      token.contentId === contentId &&
      token.contentVersion === contentVersion &&
      token.settingsVersion === settingsVersion &&
      token.translationVersion === translationVersion &&
      token.workGeneration === workGeneration
    );
  }

  function pendingKeySet() {
    const keys = new Set();
    for (const pending of pendingTranslations.values()) keys.add(pending.key);
    return keys;
  }

  function createTranslationRequest(index, sentence) {
    const requestId = nextId('translation');
    const token = Object.freeze({
      protocolVersion: WORK_PROTOCOL_VERSION,
      requestId,
      sessionId,
      sessionVersion,
      contentId,
      contentVersion,
      settingsVersion,
      translationVersion,
      workGeneration
    });
    pendingTranslations.set(requestId, {
      token,
      key: sentence.key,
      index,
      text: sentence.text
    });
    return freezeCommand('translation-request', {
      requestId,
      token,
      key: sentence.key,
      sentenceIndex: index,
      text: sentence.text,
      start: sentence.start,
      end: sentence.end
    });
  }

  function scheduleTranslations({ allowPaused = false, onlyIndex = null } = {}) {
    if (
      !isOperational() ||
      !visible ||
      !document ||
      !document.sentences.length ||
      (lastPlayback.paused && !allowPaused)
    ) {
      return [];
    }

    const pendingKeys = pendingKeySet();
    let indices;
    if (onlyIndex !== null) {
      if (
        !Number.isSafeInteger(onlyIndex) ||
        onlyIndex < 0 ||
        onlyIndex >= document.sentences.length
      ) {
        return [];
      }
      indices = [onlyIndex];
    } else {
      indices = selectTranslationIndices({
        sentences: document.sentences,
        activeIndex,
        withinWindow,
        lookaheadSentences: policy.scheduling.lookaheadSentences,
        hasReady: (key) => translations.has(key),
        hasPending: (key) => pendingKeys.has(key),
        hasFailed: (key) => failures.has(key)
      });
    }

    const commands = [];
    for (const index of indices) {
      const sentence = document.sentences[index];
      if (
        translations.has(sentence.key) ||
        pendingKeys.has(sentence.key) ||
        (failures.has(sentence.key) && onlyIndex === null)
      ) {
        continue;
      }
      commands.push(createTranslationRequest(index, sentence));
      pendingKeys.add(sentence.key);
    }

    if (commands.length) {
      const stateEvent = commitState();
      dispatch([stateEvent, ...commands]);
    }
    return commands;
  }

  function evictTranslationsFor(requiredBytes, protectedKey) {
    const pendingKeys = pendingKeySet();
    while (
      translationBytes + requiredBytes > policy.limits.maxSessionTranslationBytes ||
      cueBytes + translationBytes + requiredBytes > policy.limits.maxSessionBytes
    ) {
      let victim = null;
      for (const candidate of translations.keys()) {
        if (candidate !== protectedKey && !pendingKeys.has(candidate)) {
          victim = candidate;
          break;
        }
      }
      if (!victim) return false;
      const entry = translations.get(victim);
      translationBytes -= entry.bytes;
      translations.delete(victim);
    }
    return true;
  }

  function failPendingTranslation(pending, errorCode, retryable) {
    pendingTranslations.delete(pending.token.requestId);
    failures.set(pending.key, {
      errorCode,
      retryable,
      settingsVersion,
      contentVersion
    });
  }

  function ensureLoadRequest(request) {
    if (!isRecord(request) || typeof request.load !== 'function') {
      return null;
    }
    return request;
  }

  function makeLoadToken() {
    return Object.freeze({
      protocolVersion: WORK_PROTOCOL_VERSION,
      requestId: nextId('load'),
      sessionId,
      sessionVersion,
      contentId,
      contentVersion,
      loadGeneration
    });
  }

  function failLoad(code, token, events = []) {
    if (!isLoadCurrent(token)) return { ok: false, reason: 'canceled' };
    loadAbortController = null;
    loadToken = null;
    loadStatus = 'failed';
    loadDetail = safeErrorCode(code, 'source-failed');
    document = null;
    cueBytes = 0;
    documentVersion += 1;
    activeIndex = -1;
    withinWindow = false;
    activeWordIndex = null;
    playbackMemory = {
      lastTime: null,
      lastIndex: null,
      pausedKey: null
    };
    const stateEvent = commitState();
    dispatch([...events, stateEvent]);
    return { ok: false, reason: loadDetail };
  }

  async function consumeSource(source, token, signal, gate) {
    const sourceResult = source.load(token, { signal });
    if (sourceResult && typeof sourceResult.then === 'function' && !sourceResult[Symbol.asyncIterator]) {
      const single = await sourceResult;
      const accepted = gate.accept(single);
      if (!accepted.ok) return accepted;
      return accepted.complete ? accepted : { ok: false, error: { code: 'incomplete-source' } };
    }

    if (!sourceResult || (!sourceResult[Symbol.asyncIterator] && !sourceResult[Symbol.iterator])) {
      return { ok: false, error: { code: 'invalid-batch' } };
    }

    for await (const batch of sourceResult) {
      if (!isLoadCurrent(token) || signal.aborted) return { ok: false, reason: 'canceled' };
      const accepted = gate.accept(batch);
      if (!accepted.ok) return accepted;
      if (accepted.complete) return accepted;
    }
    return { ok: false, error: { code: 'incomplete-source' } };
  }

  async function loadFromSource(source, { reload = false } = {}) {
    if (destroyed) return { ok: false, reason: 'destroyed' };
    if (!isOperational() || !visible || !hasContent()) {
      return { ok: false, reason: 'inactive' };
    }
    const validSource = ensureLoadRequest(source);
    if (!validSource) return { ok: false, reason: 'invalid-source' };
    if (document && !reload) return { ok: true, alreadyLoaded: true };

    abortLoad();
    const cancelEvents = [];
    if (reload) {
      workGeneration += 1;
      cancelEvents.push(...cancelPendingTranslations('source-reload'));
      clearDocumentState();
    }

    const token = makeLoadToken();
    loadToken = token;
    loadAbortController = new AbortController();
    loadStatus = 'loading';
    loadDetail = null;
    const loadingEvent = commitState();
    dispatch([...cancelEvents, loadingEvent]);

    const gate = createSubtitleBatchGate({
      requestId: token.requestId,
      contentId: token.contentId,
      contentVersion: token.contentVersion,
      limits: policy.limits
    });

    try {
      const accepted = await consumeSource(
        validSource,
        token,
        loadAbortController.signal,
        gate
      );
      if (!isLoadCurrent(token)) return { ok: false, reason: 'canceled' };
      if (!accepted.ok) {
        return failLoad(accepted.error ? accepted.error.code : accepted.reason, token);
      }

      const built = buildSubtitleDocument({
        contentId,
        contentVersion,
        cues: accepted.cues,
        policy
      });
      if (!built.ok) return failLoad(built.error.code, token);
      if (!isLoadCurrent(token)) return { ok: false, reason: 'canceled' };

      loadAbortController = null;
      loadToken = null;
      document = built.document;
      cueBytes = document.byteLength;
      documentVersion += 1;
      loadStatus = document.sentences.length ? 'ready' : 'empty';
      loadDetail = null;
      failures.clear();
      evaluateDocumentPosition();
      const loadEvents = [];
      if (controls.repeat.enabled && document.sentences.length) {
        const targetIndex = (
          Number.isSafeInteger(controls.repeat.index) &&
          controls.repeat.index >= 0 &&
          controls.repeat.index < document.sentences.length
        )
          ? controls.repeat.index
          : (activeIndex >= 0 ? activeIndex : 0);
        controls.repeat.index = targetIndex;
        const sentence = document.sentences[targetIndex];
        if (
          lastPlayback.currentTime >= sentence.end - policy.playback.repeatEndEpsilon ||
          lastPlayback.currentTime < sentence.start - policy.playback.repeatRewindMargin
        ) {
          playbackMemory.pausedKey = null;
          loadEvents.push(freezeCommand('media-seek', { time: sentence.start }));
          if (lastPlayback.paused) loadEvents.push(freezeCommand('media-play', {}));
        }
      }
      const stateEvent = commitState();
      dispatch([stateEvent, ...loadEvents]);
      if (!lastPlayback.paused) scheduleTranslations();
      return { ok: true, status: loadStatus };
    } catch (error) {
      if (!isLoadCurrent(token)) return { ok: false, reason: 'canceled' };
      if (error && error.name === 'AbortError' && !loadAbortController.signal.aborted) {
        return failLoad('source-aborted', token);
      }
      return failLoad(error && error.code, token);
    }
  }

  function reportPlayback(playback) {
    if (destroyed) return { ok: false, reason: 'destroyed' };
    if (!isRecord(playback)) return { ok: false, reason: 'invalid-playback' };
    const { currentTime, paused } = playback;
    if (
      typeof currentTime !== 'number' ||
      !Number.isFinite(currentTime) ||
      currentTime < 0 ||
      typeof paused !== 'boolean'
    ) {
      return { ok: false, reason: 'invalid-playback' };
    }

    lastPlayback = { currentTime, paused, hasReport: true };
    if (!visible || !isOperational()) return { ok: true, effects: [] };

    if (!document || !document.sentences.length) {
      const stateEvent = commitState();
      dispatch([stateEvent]);
      return { ok: true, effects: [] };
    }

    const decision = decidePlayback({
      document,
      previous: playbackMemory,
      currentTime,
      paused,
      mode,
      controls,
      policy
    });
    activeIndex = decision.activeIndex;
    withinWindow = decision.withinWindow;
    activeWordIndex = decision.activeWordIndex;
    playbackMemory = decision.previous;
    if (decision.repeatIndex !== null) controls.repeat.index = decision.repeatIndex;

    const stateEvent = commitState();
    const mediaCommands = decision.effects.map((effect) => (
      effect.name === 'media-seek'
        ? freezeCommand(effect.name, { time: effect.time })
        : freezeCommand(effect.name)
    ));
    dispatch([stateEvent, ...mediaCommands]);

    if (!paused && !decision.scheduleSuppressed && decision.withinWindow) {
      scheduleTranslations();
    }
    return { ok: true, effects: decision.effects };
  }

  function acceptTranslation(result) {
    if (destroyed) return { ok: false, reason: 'destroyed' };
    if (!isRecord(result) || typeof result.requestId !== 'string') {
      return { ok: false, reason: 'invalid-result' };
    }
    const pending = pendingTranslations.get(result.requestId);
    if (!pending || !sameToken(pending.token, result.token)) {
      return { ok: false, reason: 'unknown-or-stale-request' };
    }
    if (!isWorkCurrent(pending.token)) {
      pendingTranslations.delete(result.requestId);
      dispatch([commitState()]);
      return { ok: false, reason: 'stale-request' };
    }
    if (typeof result.text !== 'string' || !result.text.trim()) {
      failPendingTranslation(pending, 'invalid-translation', false);
      dispatch([commitState()]);
      return { ok: false, reason: 'invalid-text' };
    }
    if (codePointLength(result.text) > policy.limits.maxTranslationChars) {
      failPendingTranslation(pending, 'translation-too-large', false);
      dispatch([commitState()]);
      return { ok: false, reason: 'translation-too-large' };
    }

    const bytes = CUE_RECORD_OVERHEAD_BYTES +
      TRANSLATION_EDGE_PADDING +
      utf8ByteLength(result.text);
    if (
      bytes > policy.limits.maxSessionTranslationBytes ||
      cueBytes + bytes > policy.limits.maxSessionBytes
    ) {
      failPendingTranslation(pending, 'translation-budget-exceeded', false);
      dispatch([commitState()]);
      return { ok: false, reason: 'translation-budget-exceeded' };
    }

    const existing = translations.get(pending.key);
    if (existing) translationBytes -= existing.bytes;
    if (!evictTranslationsFor(bytes, pending.key)) {
      if (existing) {
        translations.set(pending.key, existing);
        translationBytes += existing.bytes;
      }
      failPendingTranslation(pending, 'translation-budget-exceeded', false);
      dispatch([commitState()]);
      return { ok: false, reason: 'translation-budget-exceeded' };
    }

    pendingTranslations.delete(result.requestId);
    failures.delete(pending.key);
    translations.set(pending.key, {
      text: result.text,
      bytes,
      requestId: result.requestId
    });
    translationBytes += bytes;
    dispatch([commitState()]);
    return { ok: true };
  }

  function failTranslation(result) {
    if (destroyed) return { ok: false, reason: 'destroyed' };
    if (!isRecord(result) || typeof result.requestId !== 'string') {
      return { ok: false, reason: 'invalid-result' };
    }
    const pending = pendingTranslations.get(result.requestId);
    if (!pending || !sameToken(pending.token, result.token)) {
      return { ok: false, reason: 'unknown-or-stale-request' };
    }
    if (!isWorkCurrent(pending.token)) {
      pendingTranslations.delete(result.requestId);
      dispatch([commitState()]);
      return { ok: false, reason: 'stale-request' };
    }

    failPendingTranslation(
      pending,
      safeErrorCode(result.errorCode, 'translation-failed'),
      result.retryable === true
    );
    dispatch([commitState()]);
    return { ok: true };
  }

  function retryTranslation(key) {
    if (
      destroyed ||
      !isOperational() ||
      !visible ||
      !document ||
      typeof key !== 'string'
    ) {
      return { ok: false, reason: 'inactive' };
    }
    const index = document.sentences.findIndex((sentence) => sentence.key === key);
    if (index < 0) return { ok: false, reason: 'unknown-key' };
    if (translations.has(key)) return { ok: false, reason: 'already-ready' };
    for (const pending of pendingTranslations.values()) {
      if (pending.key === key) return { ok: false, reason: 'already-pending' };
    }

    failures.delete(key);
    const commands = scheduleTranslations({ allowPaused: true, onlyIndex: index });
    return commands.length
      ? { ok: true }
      : { ok: false, reason: 'not-scheduled' };
  }

  function setMode(nextMode) {
    if (destroyed) return { ok: false, reason: 'destroyed' };
    if (!isSubtitleMode(nextMode)) return { ok: false, reason: 'invalid-mode' };
    if (nextMode === mode) return { ok: true };

    const wasOperational = isOperational();
    mode = nextMode;
    const nowOperational = isOperational();
    const events = [];

    if (wasOperational && !nowOperational) {
      workGeneration += 1;
      abortLoad();
      events.push(...cancelPendingTranslations('mode-off'));
      clearDocumentState();
    } else if (!wasOperational && nowOperational) {
      loadStatus = 'idle';
      loadDetail = null;
      evaluateDocumentPosition();
      if (visible && hasContent()) {
        events.push(freezeCommand('load-required', {}));
      }
    } else if (nowOperational) {
      if (document) {
        const sentence = currentActiveSentence();
        activeWordIndex = mode === 'learning' && withinWindow && sentence
          ? (findWordState(sentence, lastPlayback.currentTime)?.index ?? null)
          : null;
      }
    }

    events.unshift(commitState());
    dispatch(events);
    if (nowOperational && !lastPlayback.paused) scheduleTranslations();
    return { ok: true };
  }

  function setEnabled(nextEnabled) {
    if (destroyed) return { ok: false, reason: 'destroyed' };
    if (typeof nextEnabled !== 'boolean') return { ok: false, reason: 'invalid-enabled' };
    if (nextEnabled === enabled) return { ok: true };

    const wasOperational = isOperational();
    enabled = nextEnabled;
    const nowOperational = isOperational();
    const events = [];

    if (wasOperational && !nowOperational) {
      workGeneration += 1;
      abortLoad();
      events.push(...cancelPendingTranslations('disabled'));
      clearDocumentState();
    } else if (!wasOperational && nowOperational) {
      loadStatus = 'idle';
      loadDetail = null;
      evaluateDocumentPosition();
      if (visible && hasContent()) {
        events.push(freezeCommand('load-required', {}));
      }
    }

    events.unshift(commitState());
    dispatch(events);
    return { ok: true };
  }

  function setVisibility(nextVisible) {
    if (destroyed) return { ok: false, reason: 'destroyed' };
    if (typeof nextVisible !== 'boolean') return { ok: false, reason: 'invalid-visible' };
    if (nextVisible === visible) return { ok: true };

    const events = [];
    visible = nextVisible;
    if (!nextVisible) {
      workGeneration += 1;
      abortLoad();
      events.push(...cancelPendingTranslations('hidden'));
      if (loadStatus === 'loading') {
        loadStatus = document ? (document.sentences.length ? 'ready' : 'empty') : 'idle';
        loadDetail = null;
      }
      activeIndex = -1;
      withinWindow = false;
      activeWordIndex = null;
      playbackMemory = {
        lastTime: null,
        lastIndex: null,
        pausedKey: null
      };
    } else {
      evaluateDocumentPosition();
      if (isOperational() && !document && hasContent()) {
        events.push(freezeCommand('load-required', {}));
      }
    }
    events.unshift(commitState());
    dispatch(events);
    return { ok: true };
  }

  function setSettingsSnapshot(snapshot) {
    if (destroyed) return { ok: false, reason: 'destroyed' };
    if (!isRecord(snapshot)) return { ok: false, reason: 'invalid-snapshot' };

    const nextSettingsVersion = snapshot.settingsVersion === undefined
      ? settingsVersion
      : snapshot.settingsVersion;
    const nextTranslationVersion = snapshot.translationVersion === undefined
      ? translationVersion
      : snapshot.translationVersion;
    const nextMode = snapshot.mode === undefined ? mode : snapshot.mode;
    const nextEnabled = snapshot.enabled === undefined ? enabled : snapshot.enabled;

    if (
      !Number.isSafeInteger(nextSettingsVersion) ||
      nextSettingsVersion < settingsVersion ||
      !Number.isSafeInteger(nextTranslationVersion) ||
      nextTranslationVersion < translationVersion ||
      !isSubtitleMode(nextMode) ||
      typeof nextEnabled !== 'boolean'
    ) {
      return { ok: false, reason: 'invalid-snapshot' };
    }

    const wasOperational = isOperational();
    const settingsChanged = nextSettingsVersion !== settingsVersion;
    const translationChanged = nextTranslationVersion !== translationVersion;
    const modeChanged = nextMode !== mode;

    settingsVersion = nextSettingsVersion;
    translationVersion = nextTranslationVersion;
    mode = nextMode;
    enabled = nextEnabled;
    const nowOperational = isOperational();
    const events = [];

    if (wasOperational && !nowOperational) {
      workGeneration += 1;
      abortLoad();
      events.push(...cancelPendingTranslations('settings-disabled'));
      clearDocumentState();
    } else if (!wasOperational && nowOperational) {
      loadStatus = 'idle';
      loadDetail = null;
      evaluateDocumentPosition();
      if (visible && hasContent()) {
        events.push(freezeCommand('load-required', {}));
      }
    } else if (nowOperational && wasOperational) {
      if (translationChanged) {
        workGeneration += 1;
        events.push(...cancelPendingTranslations('translation-settings-changed'));
        translations.clear();
        translationBytes = 0;
        failures.clear();
      } else if (settingsChanged) {
        workGeneration += 1;
        events.push(...cancelPendingTranslations('settings-changed'));
        failures.clear();
      }
      if (document) {
        const sentence = currentActiveSentence();
        activeWordIndex = mode === 'learning' && withinWindow && sentence
          ? (findWordState(sentence, lastPlayback.currentTime)?.index ?? null)
          : null;
      }
    }

    events.unshift(commitState());
    dispatch(events);

    if (
      nowOperational &&
      wasOperational &&
      (settingsChanged || translationChanged || modeChanged) &&
      !lastPlayback.paused
    ) {
      scheduleTranslations();
    }
    return { ok: true };
  }

  function switchContent({ contentId: nextContentId = null, contentVersion: nextContentVersion = null } = {}) {
    if (destroyed) return { ok: false, reason: 'destroyed' };
    if (!validateContentPair(nextContentId, nextContentVersion)) {
      return { ok: false, reason: 'invalid-content' };
    }

    workGeneration += 1;
    abortLoad();
    const events = cancelPendingTranslations('content-changed');
    clearDocumentState();
    documentVersion = 0;
    contentId = nextContentId;
    contentVersion = nextContentVersion;
    lastPlayback = {
      currentTime: 0,
      paused: true,
      hasReport: false
    };
    resetSessionIdentity();

    if (isOperational() && visible && hasContent()) {
      events.push(freezeCommand('load-required', {}));
    }
    events.unshift(commitState());
    dispatch(events);
    return { ok: true };
  }

  function markUnavailable(code = 'host-structure-changed') {
    if (destroyed) return { ok: false, reason: 'destroyed' };
    workGeneration += 1;
    abortLoad();
    const events = cancelPendingTranslations('host-changed');
    clearDocumentState();
    documentVersion += 1;
    loadStatus = 'failed';
    loadDetail = safeErrorCode(code, 'host-structure-changed');
    events.unshift(commitState());
    dispatch(events);
    return { ok: true };
  }

  function setAutoPause(nextAutoPause) {
    if (destroyed) return { ok: false, reason: 'destroyed' };
    if (typeof nextAutoPause !== 'boolean') return { ok: false, reason: 'invalid-auto-pause' };
    if (controls.autoPause === nextAutoPause) return { ok: true };
    controls.autoPause = nextAutoPause;
    if (!nextAutoPause) {
      playbackMemory.pausedKey = null;
    } else {
      const sentence = currentActiveSentence();
      const latchWindow = policy.playback.autoPause.enableLatchOffsetSeconds;
      if (
        lastPlayback.hasReport &&
        lastPlayback.paused &&
        sentence &&
        lastPlayback.currentTime >= sentence.end - latchWindow
      ) {
        playbackMemory.pausedKey = sentence.key;
      }
    }
    dispatch([commitState()]);
    return { ok: true };
  }

  function setRepeat(enabledValue, indexValue = null) {
    if (destroyed) return { ok: false, reason: 'destroyed' };
    if (typeof enabledValue !== 'boolean') return { ok: false, reason: 'invalid-repeat' };

    const events = [];
    if (!enabledValue) {
      controls.repeat.enabled = false;
      controls.repeat.index = null;
    } else if (!document || !document.sentences.length) {
      controls.repeat.enabled = true;
      controls.repeat.index = Number.isSafeInteger(indexValue) && indexValue >= 0
        ? indexValue
        : null;
    } else {
      let index = indexValue;
      if (!Number.isSafeInteger(index)) {
        index = activeIndex >= 0 ? activeIndex : 0;
      }
      if (index >= 0 && index < document.sentences.length) {
        controls.repeat.enabled = true;
        controls.repeat.index = index;
        const sentence = document.sentences[index];
        playbackMemory.pausedKey = null;
        events.push(freezeCommand('media-seek', { time: sentence.start }));
        if (lastPlayback.paused) events.push(freezeCommand('media-play', {}));
      } else {
        controls.repeat.enabled = false;
        controls.repeat.index = null;
      }
    }
    events.unshift(commitState());
    dispatch(events);
    return { ok: true };
  }

  function getDocument() {
    return document;
  }

  function getSentence(index) {
    if (!document || !Number.isSafeInteger(index)) return null;
    return document.sentences[index] || null;
  }

  function getTranslation(key) {
    if (destroyed || typeof key !== 'string') return null;
    const ready = translations.get(key);
    if (ready) {
      translations.delete(key);
      translations.set(key, ready);
      return freezeTranslation('ready', ready.text, null);
    }
    for (const pending of pendingTranslations.values()) {
      if (pending.key === key) return freezeTranslation('pending', null, null);
    }
    const failure = failures.get(key);
    if (failure) return freezeTranslation('failed', null, failure.errorCode);
    return freezeTranslation('missing', null, null);
  }

  function subscribe(listener) {
    if (destroyed) return () => {};
    if (typeof listener !== 'function') throw new TypeError('listener must be a function');
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function destroy() {
    if (destroyed) return;
    const events = cancelPendingTranslations('destroyed');
    abortLoad();
    clearDocumentState();
    destroyed = true;
    const candidate = buildStateCandidate();
    if (!sameState(state, candidate)) {
      state = Object.freeze({
        ...candidate,
        revision: state.revision + 1,
        updatedAt: now()
      });
      events.unshift(Object.freeze({ type: 'state', state }));
    }
    dispatch(events);
    listeners = new Set();
  }

  return Object.freeze({
    getState: () => state,
    getDocument,
    getSentence,
    getTranslation,
    subscribe,
    loadFromSource,
    reportPlayback,
    acceptTranslation,
    failTranslation,
    retryTranslation,
    setMode,
    setEnabled,
    setVisibility,
    setSettingsSnapshot,
    switchContent,
    markUnavailable,
    setAutoPause,
    setRepeat,
    destroy
  });
}
