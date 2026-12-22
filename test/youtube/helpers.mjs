import { createSubtitleCore } from '../../src/youtube/subtitles/core.mjs';
import { createCompatibilityPolicy } from '../../src/youtube/subtitles/policy.mjs';

export function createFakeClock(initial = 0) {
  let value = initial;
  return {
    now() {
      return value;
    },
    advance(milliseconds) {
      value += milliseconds;
      return value;
    },
    set(nextValue) {
      value = nextValue;
      return value;
    }
  };
}

export function createLimits(overrides = {}) {
  return {
    maxBatchItems: 50,
    maxBatchBytes: 16 * 1024,
    maxBatches: 16,
    maxSessionItems: 5000,
    maxSessionBytes: 1024 * 1024,
    maxSessionTranslationBytes: 64 * 1024,
    maxTextChars: 500,
    maxTranslationChars: 1000,
    maxIdentityChars: 128,
    ...overrides
  };
}

export function createTestPolicy({ limits = {}, ...overrides } = {}) {
  return createCompatibilityPolicy({
    limits: createLimits(limits),
    ...overrides
  });
}

export function cue(start, end, text, words = []) {
  return { start, end, text, words };
}

export function createHarness(options = {}) {
  const clock = options.clock || createFakeClock(1000);
  const policy = options.policy || createTestPolicy();
  const events = [];
  const core = createSubtitleCore({
    instanceId: 'test-core',
    clock,
    policy,
    contentId: 'video-a',
    contentVersion: 'content-1',
    settingsVersion: 1,
    translationVersion: 1,
    mode: 'legacy',
    enabled: true,
    visible: true,
    ...options
  });
  core.subscribe((event) => events.push(event));

  return {
    clock,
    policy,
    core,
    events,
    drainEvents() {
      return events.splice(0, events.length);
    },
    commands(name, eventList = events) {
      return eventList.filter((event) => event.type === 'command' && event.name === name);
    },
    states(eventList = events) {
      return eventList.filter((event) => event.type === 'state').map((event) => event.state);
    }
  };
}

export function flushTasks() {
  return new Promise((resolve) => setImmediate(resolve));
}
