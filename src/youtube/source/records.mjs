import {
  BATCH_OVERHEAD_BYTES,
  CUE_RECORD_OVERHEAD_BYTES,
  WORD_RECORD_OVERHEAD_BYTES,
  codePointLength,
  collapseWhitespace,
  fail,
  isFiniteNonNegative,
  isRecord,
  ok,
  utf8ByteLength
} from './validation.mjs';

function normalizeWordList(rawWords, limits, state) {
  if (rawWords === undefined) return [];
  if (!Array.isArray(rawWords)) return null;

  const words = [];
  for (let index = 0; index < rawWords.length; index += 1) {
    state.bytes += WORD_RECORD_OVERHEAD_BYTES;
    if (state.bytes > limits.maxBytes) return null;

    const raw = rawWords[index];
    if (!isRecord(raw)) return null;
    if (typeof raw.text !== 'string') return null;
    if (codePointLength(raw.text) > limits.maxTextChars) return null;
    if (!isFiniteNonNegative(raw.start) || !isFiniteNonNegative(raw.end) || raw.end < raw.start) {
      return null;
    }

    state.bytes += utf8ByteLength(raw.text);
    if (state.bytes > limits.maxBytes) return null;

    const text = collapseWhitespace(raw.text);
    if (!text) continue;

    const previous = words[words.length - 1];
    if (previous) {
      if (raw.start < previous.start || raw.end < previous.end) return null;
      if (previous.text === text && previous.start === raw.start) continue;
    }

    words.push({
      text,
      start: raw.start,
      end: raw.end
    });
  }
  return words;
}

export function normalizeCueRecords(records, limits) {
  if (!Array.isArray(records)) return fail('invalid-shape', { field: 'records' });
  if (records.length > limits.maxItems) return fail('too-many-items');

  const state = { bytes: BATCH_OVERHEAD_BYTES };
  const cues = [];

  for (let index = 0; index < records.length; index += 1) {
    const raw = records[index];
    if (!isRecord(raw)) return fail('invalid-cue', { index });

    state.bytes += CUE_RECORD_OVERHEAD_BYTES;
    if (state.bytes > limits.maxBytes) return fail('payload-too-large');

    if (!isFiniteNonNegative(raw.start)) return fail('invalid-time', { index, field: 'start' });
    if (!isFiniteNonNegative(raw.end) || raw.end < raw.start) {
      return fail('invalid-time', { index, field: 'end' });
    }
    if (typeof raw.text !== 'string') return fail('invalid-text', { index });
    if (codePointLength(raw.text) > limits.maxTextChars) return fail('text-too-long', { index });

    state.bytes += utf8ByteLength(raw.text);
    if (state.bytes > limits.maxBytes) return fail('payload-too-large');

    const words = normalizeWordList(raw.words, limits, state);
    if (words === null) return fail('invalid-words', { index });

    const text = collapseWhitespace(raw.text);
    if (text && codePointLength(text) > limits.maxTextChars) return fail('text-too-long', { index });
    if (!text) continue;

    const cue = {
      start: raw.start,
      end: raw.end,
      text,
      words
    };
    cues.push(cue);
  }

  return ok({
    cues,
    bytes: state.bytes
  });
}
