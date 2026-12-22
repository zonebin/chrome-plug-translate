import { normalizeCueRecords } from './records.mjs';
import { BATCH_OVERHEAD_BYTES, fail, isRecord, ok } from './validation.mjs';

export const SUBTITLE_SOURCE_PROTOCOL_VERSION = 1;

export function createSubtitleBatchGate({
  requestId,
  contentId,
  contentVersion,
  limits
}) {
  let nextSequence = 0;
  let batchCount = 0;
  let itemCount = 0;
  let bytes = 0;
  let completed = false;
  let terminalError = null;
  const cues = [];

  function reject(code, extra) {
    terminalError = { code, ...extra };
    return { ok: false, error: terminalError };
  }

  function accept(batch) {
    if (terminalError) return { ok: false, error: terminalError };
    if (completed) return fail('batch-after-complete');
    if (!isRecord(batch)) return reject('invalid-batch');

    if (batch.protocolVersion !== SUBTITLE_SOURCE_PROTOCOL_VERSION) {
      return reject('unsupported-protocol-version');
    }
    if (batch.requestId !== requestId) return reject('request-mismatch');
    if (batch.contentId !== contentId) return reject('content-mismatch');
    if (batch.contentVersion !== contentVersion) return reject('content-version-mismatch');
    if (!Number.isSafeInteger(batch.sequence) || batch.sequence < 0) {
      return reject('invalid-sequence');
    }
    if (batch.sequence < nextSequence) return reject('duplicate-or-stale-batch');
    if (batch.sequence > nextSequence) return reject('out-of-order-batch');
    if (typeof batch.final !== 'boolean') return reject('invalid-final-flag');
    if (!Array.isArray(batch.items)) return reject('invalid-batch-items');
    if (batch.items.length > limits.maxBatchItems) return reject('batch-items-exceeded');
    if (batchCount + 1 > limits.maxBatches) return reject('too-many-batches');

    const normalized = normalizeCueRecords(batch.items, {
      maxItems: limits.maxBatchItems,
      maxBytes: limits.maxBatchBytes,
      maxTextChars: limits.maxTextChars
    });
    if (!normalized.ok) return reject(normalized.error.code, normalized.error);

    if (itemCount + normalized.cues.length > limits.maxSessionItems) {
      return reject('session-items-exceeded');
    }
    if (bytes + normalized.bytes - BATCH_OVERHEAD_BYTES > limits.maxSessionBytes) {
      return reject('session-bytes-exceeded');
    }

    batchCount += 1;
    nextSequence += 1;
    itemCount += normalized.cues.length;
    bytes += normalized.bytes - BATCH_OVERHEAD_BYTES;
    for (const cue of normalized.cues) cues.push(cue);

    if (batch.final) {
      completed = true;
      return ok({
        complete: true,
        cues,
        itemCount,
        bytes: bytes + BATCH_OVERHEAD_BYTES
      });
    }

    return ok({
      complete: false,
      itemCount,
      bytes: bytes + BATCH_OVERHEAD_BYTES
    });
  }

  return {
    accept,
    getStats() {
      return {
        batchCount,
        nextSequence,
        itemCount,
        bytes: bytes + BATCH_OVERHEAD_BYTES,
        completed,
        failed: terminalError !== null
      };
    }
  };
}
