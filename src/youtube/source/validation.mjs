export const BATCH_OVERHEAD_BYTES = 32;
export const CUE_RECORD_OVERHEAD_BYTES = 24;
export const WORD_RECORD_OVERHEAD_BYTES = 16;

export function ok(value) {
  return { ok: true, ...value };
}

export function fail(code, extra = {}) {
  return {
    ok: false,
    error: {
      code,
      ...extra
    }
  };
}

export function isRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
}

export function isFiniteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function collapseWhitespace(value) {
  return value.replace(/\s+/g, ' ').trim();
}

export function utf8ByteLength(value) {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function measureCueRecordBytes(cue) {
  let bytes = CUE_RECORD_OVERHEAD_BYTES + utf8ByteLength(cue.text);
  if (Array.isArray(cue.words)) {
    for (const word of cue.words) {
      bytes += WORD_RECORD_OVERHEAD_BYTES + utf8ByteLength(word.text);
    }
  }
  return bytes;
}

export function codePointLength(value) {
  let length = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) index += 1;
    }
    length += 1;
  }
  return length;
}
