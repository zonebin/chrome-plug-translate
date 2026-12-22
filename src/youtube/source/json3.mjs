import { normalizeCueRecords } from './records.mjs';
import {
  BATCH_OVERHEAD_BYTES,
  WORD_RECORD_OVERHEAD_BYTES,
  codePointLength,
  collapseWhitespace,
  fail,
  isFiniteNonNegative,
  isRecord,
  ok,
  utf8ByteLength
} from './validation.mjs';

export function parseJson3Captions(input, limits) {
  let payload = input;

  if (typeof input === 'string') {
    if (utf8ByteLength(input) > limits.maxBytes) return fail('payload-too-large');
    try {
      payload = JSON.parse(input);
    } catch {
      return fail('invalid-json');
    }
  }

  if (!isRecord(payload)) return fail('invalid-shape', { field: 'payload' });
  if (!Array.isArray(payload.events)) return fail('invalid-shape', { field: 'events' });
  if (payload.events.length > limits.maxItems) return fail('too-many-items');

  let bytes = BATCH_OVERHEAD_BYTES;
  const cues = [];

  for (let eventIndex = 0; eventIndex < payload.events.length; eventIndex += 1) {
    const event = payload.events[eventIndex];
    if (!isRecord(event)) return fail('invalid-event', { index: eventIndex });

    const startMs = event.tStartMs === undefined ? 0 : event.tStartMs;
    const durationMs = event.dDurationMs === undefined ? 0 : event.dDurationMs;
    if (!isFiniteNonNegative(startMs)) return fail('invalid-time', { index: eventIndex });
    if (!isFiniteNonNegative(durationMs)) return fail('invalid-time', { index: eventIndex });

    const segments = event.segs === undefined ? [] : event.segs;
    if (!Array.isArray(segments)) return fail('invalid-shape', { field: 'segs' });

    const cueStart = startMs / 1000;
    const cueEnd = (startMs + durationMs) / 1000;
    const words = [];

    for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex += 1) {
      const segment = segments[segmentIndex];
      if (!isRecord(segment)) return fail('invalid-segment', { eventIndex, segmentIndex });

      bytes += WORD_RECORD_OVERHEAD_BYTES;
      if (bytes > limits.maxBytes) return fail('payload-too-large');

      const rawText = segment.utf8 === undefined ? '' : segment.utf8;
      if (typeof rawText !== 'string') {
        return fail('invalid-text', { eventIndex, segmentIndex });
      }
      if (codePointLength(rawText) > limits.maxTextChars) {
        return fail('text-too-long', { eventIndex, segmentIndex });
      }

      bytes += utf8ByteLength(rawText);
      if (bytes > limits.maxBytes) return fail('payload-too-large');

      const offsetMs = segment.tOffsetMs === undefined ? 0 : segment.tOffsetMs;
      const segDurationMs = segment.dDurationMs === undefined ? 0 : segment.dDurationMs;
      if (!isFiniteNonNegative(offsetMs)) {
        return fail('invalid-time', { eventIndex, segmentIndex, field: 'tOffsetMs' });
      }
      if (!isFiniteNonNegative(segDurationMs)) {
        return fail('invalid-time', { eventIndex, segmentIndex, field: 'dDurationMs' });
      }

      const text = collapseWhitespace(rawText);
      if (!text) continue;

      const start = Math.min(cueEnd, cueStart + offsetMs / 1000);
      const requestedEnd = start + segDurationMs / 1000;
      const end = requestedEnd > start ? Math.min(cueEnd, requestedEnd) : Math.max(start, cueEnd);
      if (!(end > start)) continue;

      const previous = words[words.length - 1];
      if (previous && previous.text === text && Math.abs(previous.start - start) < 0.001) continue;

      words.push({ text, start, end });
    }

    const text = words.map((word) => word.text).join(' ');
    if (!text) continue;
    if (codePointLength(text) > limits.maxTextChars) {
      return fail('text-too-long', { eventIndex });
    }

    cues.push({
      start: cueStart,
      end: Math.max(cueStart, cueEnd),
      text,
      words
    });
  }

  const normalized = normalizeCueRecords(cues, {
    maxItems: limits.maxItems,
    maxBytes: limits.maxBytes,
    maxTextChars: limits.maxTextChars
  });
  if (!normalized.ok) return normalized;

  return ok({
    cues: normalized.cues,
    bytes: normalized.bytes
  });
}
