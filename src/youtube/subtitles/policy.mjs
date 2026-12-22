const MODES = new Set(['off', 'legacy', 'learning']);

const LIMIT_KEYS = [
  'maxBatchItems',
  'maxBatchBytes',
  'maxBatches',
  'maxSessionItems',
  'maxSessionBytes',
  'maxSessionTranslationBytes',
  'maxTextChars',
  'maxTranslationChars',
  'maxIdentityChars'
];

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertRecord(value, name) {
  if (!isRecord(value)) throw new TypeError(`${name} must be an object`);
}

function assertNonNegativeFinite(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative finite number`);
  }
}

function assertPositiveFinite(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive finite number`);
  }
}

function assertPositiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
}

function assertNonEmptyString(value, name) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
}

function clonePolicy(value) {
  return {
    limits: { ...value.limits },
    grouping: {
      maxGapSeconds: value.grouping.maxGapSeconds,
      maxSentenceChars: value.grouping.maxSentenceChars,
      sentenceEndChars: value.grouping.sentenceEndChars,
      fallbackCueSeconds: value.grouping.fallbackCueSeconds,
      minWordSlotSeconds: value.grouping.minWordSlotSeconds,
      wordPaddingSeconds: value.grouping.wordPaddingSeconds
    },
    scheduling: {
      lookaheadSentences: value.scheduling.lookaheadSentences
    },
    playback: {
      holdAfterEndSeconds: value.playback.holdAfterEndSeconds,
      repeatEndEpsilon: value.playback.repeatEndEpsilon,
      repeatRewindMargin: value.playback.repeatRewindMargin,
      jumpThresholdSeconds: value.playback.jumpThresholdSeconds,
      autoPause: { ...value.playback.autoPause }
    }
  };
}

function deepFreezePolicy(policy) {
  Object.freeze(policy.limits);
  Object.freeze(policy.grouping);
  Object.freeze(policy.scheduling);
  Object.freeze(policy.playback.autoPause);
  Object.freeze(policy.playback);
  Object.freeze(policy.scheduling);
  Object.freeze(policy);
  return policy;
}

export function isSubtitleMode(value) {
  return MODES.has(value);
}

export function createSubtitlePolicy(input) {
  assertRecord(input, 'policy');
  assertRecord(input.limits, 'policy.limits');
  assertRecord(input.grouping, 'policy.grouping');
  assertRecord(input.scheduling, 'policy.scheduling');
  assertRecord(input.playback, 'policy.playback');
  assertRecord(input.playback.autoPause, 'policy.playback.autoPause');

  const limits = {};
  for (const key of LIMIT_KEYS) {
    assertPositiveInteger(input.limits[key], `policy.limits.${key}`);
    limits[key] = input.limits[key];
  }

  const grouping = input.grouping;
  assertNonNegativeFinite(grouping.maxGapSeconds, 'policy.grouping.maxGapSeconds');
  assertPositiveInteger(grouping.maxSentenceChars, 'policy.grouping.maxSentenceChars');
  assertNonEmptyString(grouping.sentenceEndChars, 'policy.grouping.sentenceEndChars');
  assertPositiveFinite(grouping.fallbackCueSeconds, 'policy.grouping.fallbackCueSeconds');
  assertPositiveFinite(grouping.minWordSlotSeconds, 'policy.grouping.minWordSlotSeconds');
  assertNonNegativeFinite(grouping.wordPaddingSeconds, 'policy.grouping.wordPaddingSeconds');

  const scheduling = input.scheduling;
  assertNonNegativeFinite(scheduling.lookaheadSentences, 'policy.scheduling.lookaheadSentences');
  if (!Number.isSafeInteger(scheduling.lookaheadSentences)) {
    throw new RangeError('policy.scheduling.lookaheadSentences must be a safe integer');
  }

  const playback = input.playback;
  assertNonNegativeFinite(playback.holdAfterEndSeconds, 'policy.playback.holdAfterEndSeconds');
  assertNonNegativeFinite(playback.repeatEndEpsilon, 'policy.playback.repeatEndEpsilon');
  assertNonNegativeFinite(playback.repeatRewindMargin, 'policy.playback.repeatRewindMargin');
  assertNonNegativeFinite(playback.jumpThresholdSeconds, 'policy.playback.jumpThresholdSeconds');

  const autoPause = playback.autoPause;
  assertNonNegativeFinite(autoPause.endBeforeSeconds, 'policy.playback.autoPause.endBeforeSeconds');
  assertNonNegativeFinite(autoPause.endAfterSeconds, 'policy.playback.autoPause.endAfterSeconds');
  assertNonNegativeFinite(autoPause.holdOffsetSeconds, 'policy.playback.autoPause.holdOffsetSeconds');
  assertNonNegativeFinite(
    autoPause.rewindClearOffsetSeconds,
    'policy.playback.autoPause.rewindClearOffsetSeconds'
  );
  const enableLatchOffsetSeconds = autoPause.enableLatchOffsetSeconds === undefined
    ? COMPATIBILITY_RULES.playback.autoPause.enableLatchOffsetSeconds
    : autoPause.enableLatchOffsetSeconds;
  assertNonNegativeFinite(
    enableLatchOffsetSeconds,
    'policy.playback.autoPause.enableLatchOffsetSeconds'
  );

  return deepFreezePolicy(clonePolicy({
    limits,
    grouping,
    scheduling,
    playback: {
      ...playback,
      autoPause: {
        ...autoPause,
        enableLatchOffsetSeconds
      }
    }
  }));
}

export const COMPATIBILITY_RULES = Object.freeze({
  grouping: Object.freeze({
    maxGapSeconds: 0.65,
    maxSentenceChars: 125,
    sentenceEndChars: '.!?。！？…',
    fallbackCueSeconds: 3,
    minWordSlotSeconds: 0.04,
    wordPaddingSeconds: 0.05
  }),
  scheduling: Object.freeze({
    lookaheadSentences: 3
  }),
  playback: Object.freeze({
    holdAfterEndSeconds: 0.7,
    repeatEndEpsilon: 0.03,
    repeatRewindMargin: 0.2,
    jumpThresholdSeconds: 0.45,
    autoPause: Object.freeze({
      endBeforeSeconds: 0.035,
      endAfterSeconds: 0.65,
      holdOffsetSeconds: 0.02,
      rewindClearOffsetSeconds: 0.35,
      enableLatchOffsetSeconds: 0.2
    })
  })
});

export function createCompatibilityPolicy({ limits, ...overrides }) {
  return createSubtitlePolicy({
    limits,
    grouping: {
      ...COMPATIBILITY_RULES.grouping,
      ...(overrides.grouping || {})
    },
    scheduling: {
      ...COMPATIBILITY_RULES.scheduling,
      ...(overrides.scheduling || {})
    },
    playback: {
      ...COMPATIBILITY_RULES.playback,
      ...(overrides.playback || {}),
      autoPause: {
        ...COMPATIBILITY_RULES.playback.autoPause,
        ...((overrides.playback && overrides.playback.autoPause) || {})
      }
    }
  });
}
