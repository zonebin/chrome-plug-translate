import {
  findActiveSentence,
  findWordState,
  isWithinHold
} from '../subtitles/timeline.mjs';

export function selectTranslationIndices({
  sentences,
  activeIndex,
  withinWindow,
  lookaheadSentences,
  hasReady,
  hasPending,
  hasFailed
}) {
  if (!withinWindow || activeIndex < 0 || lookaheadSentences <= 0) return [];

  const selected = [];
  const end = Math.min(sentences.length, activeIndex + lookaheadSentences);
  for (let index = activeIndex; index < end; index += 1) {
    const key = sentences[index].key;
    if (hasReady(key) || hasPending(key) || hasFailed(key)) continue;
    selected.push(index);
  }
  return selected;
}

function pauseEffect() {
  return { name: 'media-pause' };
}

function seekEffect(time) {
  return { name: 'media-seek', time };
}

function playEffect() {
  return { name: 'media-play' };
}

export function decidePlayback({
  document,
  previous,
  currentTime,
  paused,
  mode,
  controls,
  policy
}) {
  const sentences = document ? document.sentences : [];
  const activeIndex = findActiveSentence(sentences, currentTime);
  const sentence = activeIndex >= 0 ? sentences[activeIndex] : null;
  const withinWindow = isWithinHold(sentence, currentTime, policy.playback.holdAfterEndSeconds);
  const effects = [];

  let repeatIndex = controls.repeat.index;
  if (controls.repeat.enabled && sentences.length) {
    if (
      !Number.isSafeInteger(repeatIndex) ||
      repeatIndex < 0 ||
      repeatIndex >= sentences.length
    ) {
      repeatIndex = Math.max(0, activeIndex);
    }

    const repeated = sentences[repeatIndex];
    if (
      currentTime >= repeated.end - policy.playback.repeatEndEpsilon ||
      currentTime < repeated.start - policy.playback.repeatRewindMargin
    ) {
      effects.push(seekEffect(repeated.start));
      if (paused) effects.push(playEffect());
      return {
        activeIndex,
        withinWindow,
        activeWordIndex: mode === 'learning' && withinWindow
          ? (findWordState(sentence, currentTime)?.index ?? null)
          : null,
        effects,
        previous,
        repeatIndex,
        scheduleSuppressed: true
      };
    }
  } else {
    repeatIndex = null;
  }

  let lastTime = currentTime;
  let lastIndex = activeIndex;
  let pausedKey = previous.pausedKey;
  let scheduleSuppressed = false;

  if (
    previous.lastTime !== null &&
    (currentTime < previous.lastTime ||
      currentTime - previous.lastTime >= policy.playback.jumpThresholdSeconds)
  ) {
    pausedKey = null;
  }

  if (!paused && sentence && pausedKey === sentence.key) {
    if (currentTime < sentence.end - policy.playback.autoPause.rewindClearOffsetSeconds) {
      pausedKey = null;
    }
  }

  if (
    !paused &&
    controls.autoPause &&
    !controls.repeat.enabled &&
    sentence &&
    activeIndex >= 0
  ) {
    const delta = previous.lastTime === null ? null : currentTime - previous.lastTime;
    const jumped =
      previous.lastTime !== null &&
      (delta < 0 || delta >= policy.playback.jumpThresholdSeconds);

    if (
      !jumped &&
      previous.lastIndex >= 0 &&
      activeIndex > previous.lastIndex &&
      delta !== null &&
      delta > 0 &&
      delta < policy.playback.jumpThresholdSeconds
    ) {
      const previousSentence = sentences[previous.lastIndex];
      if (previousSentence && pausedKey !== previousSentence.key) {
        pausedKey = previousSentence.key;
        effects.push(pauseEffect());
        const holdTime = Math.max(
          previousSentence.start,
          previousSentence.end - policy.playback.autoPause.holdOffsetSeconds
        );
        if (Math.abs(currentTime - holdTime) < policy.playback.jumpThresholdSeconds) {
          effects.push(seekEffect(holdTime));
        }
        scheduleSuppressed = true;
        return {
          activeIndex,
          withinWindow,
          activeWordIndex: mode === 'learning' && withinWindow
            ? (findWordState(sentence, currentTime)?.index ?? null)
            : null,
          effects,
          previous: { ...previous, pausedKey },
          repeatIndex,
          scheduleSuppressed
        };
      }
    }

    if (
      currentTime >= sentence.end - policy.playback.autoPause.endBeforeSeconds &&
      currentTime <= sentence.end + policy.playback.autoPause.endAfterSeconds &&
      pausedKey !== sentence.key
    ) {
      pausedKey = sentence.key;
      effects.push(pauseEffect());
      scheduleSuppressed = true;
    }
  }

  const wordState = mode === 'learning' && withinWindow
    ? findWordState(sentence, currentTime)
    : null;

  return {
    activeIndex,
    withinWindow,
    activeWordIndex: wordState ? wordState.index : null,
    effects,
    previous: {
      lastTime,
      lastIndex,
      pausedKey
    },
    repeatIndex,
    scheduleSuppressed
  };
}
