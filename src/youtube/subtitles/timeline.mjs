import { normalizeCueRecords } from '../source/records.mjs';
import { codePointLength, fail, ok } from '../source/validation.mjs';

function splitWhitespaceTokens(text) {
  return text.split(/\s+/).filter(Boolean);
}

function mix32(text, seed, multiplier) {
  let hash = seed >>> 0;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, multiplier);
    hash ^= hash >>> 15;
  }
  return hash >>> 0;
}

export function hashText64(text) {
  const first = mix32(text, 2166136261, 16777619);
  const second = mix32(text, 2654435769, 2246822519);
  return first.toString(36).padStart(7, '0') + second.toString(36).padStart(7, '0');
}

export function makeSentenceKey({ contentId, contentVersion, index, text }) {
  const identity = hashText64(`${contentId}\u0000${contentVersion}`);
  return `subv1:${identity}:${index}:${text.length}:${hashText64(text)}`;
}

function estimateWords(cue, policy) {
  const tokens = splitWhitespaceTokens(cue.text);
  if (!tokens.length) return [];

  const duration = Math.max(policy.grouping.minWordSlotSeconds, cue.end - cue.start);
  const weights = tokens.map((token) => Math.max(1, token.length));
  const total = weights.reduce((sum, weight) => sum + weight, 0) || 1;
  let cursor = cue.start;

  return tokens.map((text, index) => {
    const span = duration * weights[index] / total;
    const word = {
      text,
      start: cursor,
      end: cursor + span
    };
    cursor = word.end;
    return word;
  });
}

function endsSentence(text, terminatorSet) {
  const characters = Array.from(text.trim());
  if (!characters.length) return false;
  return terminatorSet.has(characters[characters.length - 1]);
}

function alignWords(rawWords, tokens, sentence, policy) {
  const words = rawWords.slice(0, tokens.length).map((word) => {
    const start = Math.min(Math.max(word.start, sentence.start), sentence.end);
    const end = Math.min(Math.max(word.end, start), sentence.end);
    return { text: word.text, start, end };
  });

  while (words.length < tokens.length) {
    const last = words[words.length - 1];
    const start = last ? last.end : sentence.start;
    const end = last
      ? Math.min(sentence.end, last.end + policy.grouping.wordPaddingSeconds)
      : sentence.end;
    words.push({
      text: '',
      start,
      end: Math.max(start, end)
    });
  }

  return words;
}

export function buildSubtitleDocument({
  contentId,
  contentVersion,
  cues,
  policy
}) {
  if (typeof contentId !== 'string' || !contentId.trim()) {
    return fail('invalid-content-id');
  }
  if (typeof contentVersion !== 'string' || !contentVersion.trim()) {
    return fail('invalid-content-version');
  }
  if (
    codePointLength(contentId) > policy.limits.maxIdentityChars ||
    codePointLength(contentVersion) > policy.limits.maxIdentityChars
  ) {
    return fail('identity-too-long');
  }

  const normalized = normalizeCueRecords(cues, {
    maxItems: policy.limits.maxSessionItems,
    maxBytes: policy.limits.maxSessionBytes,
    maxTextChars: policy.limits.maxTextChars
  });
  if (!normalized.ok) return normalized;

  const sorted = normalized.cues
    .map((cue, originalIndex) => ({ cue, originalIndex }))
    .sort((left, right) => {
      if (left.cue.start !== right.cue.start) return left.cue.start - right.cue.start;
      return left.originalIndex - right.originalIndex;
    })
    .map(({ cue }) => cue);

  const repaired = [];
  for (let index = 0; index < sorted.length; index += 1) {
    const cue = sorted[index];
    let end = cue.end;
    if (!(end > cue.start)) {
      const next = sorted[index + 1];
      end = next && next.start > cue.start
        ? next.start
        : cue.start + policy.grouping.fallbackCueSeconds;
    }
    repaired.push({
      start: cue.start,
      end,
      text: cue.text,
      words: cue.words
    });
  }

  const deduplicated = [];
  const seen = new Set();
  for (const cue of repaired) {
    const fingerprint = `${cue.start}\u0000${cue.end}\u0000${cue.text}`;
    if (seen.has(fingerprint)) continue;
    seen.add(fingerprint);
    deduplicated.push(cue);
  }

  const terminators = new Set(Array.from(policy.grouping.sentenceEndChars));
  const grouped = [];
  let current = null;

  for (const cue of deduplicated) {
    const cueWords = cue.words.length ? cue.words.slice() : estimateWords(cue, policy);
    if (!current) {
      current = {
        start: cue.start,
        end: cue.end,
        text: cue.text,
        words: cueWords
      };
      continue;
    }

    const gap = cue.start - current.end;
    const combined = `${current.text} ${cue.text}`.replace(/\s+/g, ' ').trim();
    if (
      gap <= policy.grouping.maxGapSeconds &&
      !endsSentence(current.text, terminators) &&
      combined.length <= policy.grouping.maxSentenceChars
    ) {
      current.text = combined;
      current.end = cue.end;
      current.words = current.words.concat(cueWords);
    } else {
      grouped.push(current);
      current = {
        start: cue.start,
        end: cue.end,
        text: cue.text,
        words: cueWords
      };
    }
  }
  if (current) grouped.push(current);

  const sentences = grouped.map((sentence, index) => {
    const tokens = splitWhitespaceTokens(sentence.text);
    const words = alignWords(
      sentence.words.length ? sentence.words : estimateWords(sentence, policy),
      tokens,
      sentence,
      policy
    );
    return Object.freeze({
      key: makeSentenceKey({
        contentId,
        contentVersion,
        index,
        text: sentence.text
      }),
      index,
      start: sentence.start,
      end: sentence.end,
      text: sentence.text,
      words: Object.freeze(words.map((word) => Object.freeze(word)))
    });
  });

  return ok({
    document: Object.freeze({
      contentId,
      contentVersion,
      sentences: Object.freeze(sentences),
      byteLength: normalized.bytes
    })
  });
}

export function findActiveSentence(sentences, time) {
  let low = 0;
  let high = sentences.length - 1;
  let answer = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (sentences[middle].start <= time) {
      answer = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return answer;
}

export function isWithinHold(sentence, time, holdAfterEndSeconds) {
  return Boolean(sentence) && time <= sentence.end + holdAfterEndSeconds;
}

export function findWordState(sentence, time) {
  if (!sentence || !sentence.words.length) return null;

  let nextIndex = -1;
  let nextEnd = Infinity;
  let latestIndex = sentence.words.length - 1;
  let latestEnd = -Infinity;

  for (let index = 0; index < sentence.words.length; index += 1) {
    const word = sentence.words[index];
    if (time >= word.start && time < word.end) {
      return { index, current: true };
    }
    if (time < word.end && word.end < nextEnd) {
      nextEnd = word.end;
      nextIndex = index;
    }
    if (word.end >= latestEnd) {
      latestEnd = word.end;
      latestIndex = index;
    }
  }

  return {
    index: nextIndex >= 0 ? nextIndex : latestIndex,
    current: false
  };
}
