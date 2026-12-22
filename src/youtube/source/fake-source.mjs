import { SUBTITLE_SOURCE_PROTOCOL_VERSION } from './batch-gate.mjs';

function makeAbortError() {
  const error = new Error('aborted');
  error.name = 'AbortError';
  error.code = 'aborted';
  return error;
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function chunkItems(items, size) {
  if (!items.length) return [[]];
  const chunks = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

export function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function createFakeSubtitleSource({ scripts = [], clock } = {}) {
  const queue = scripts.map((script) => ({ ...script, consumed: false }));
  const calls = [];
  const stats = {
    loads: 0,
    completed: 0,
    aborted: 0,
    failed: 0
  };

  function findScript(request) {
    for (const script of queue) {
      if (
        !script.consumed &&
        script.contentId === request.contentId &&
        script.contentVersion === request.contentVersion
      ) {
        return script;
      }
    }
    return null;
  }

  async function* load(request, { signal } = {}) {
    stats.loads += 1;
    calls.push({
      request: { ...request },
      startedAt: clock ? clock.now() : 0
    });

    const script = findScript(request);
    if (!script) {
      stats.failed += 1;
      throw codedError('source-unavailable');
    }
    if (!script.repeat) script.consumed = true;

    let completed = false;
    let abortAccounted = false;
    try {
      if (signal && signal.aborted) throw makeAbortError();

      if (typeof script.load === 'function') {
        const custom = script.load(request, { signal });
        for await (const batch of custom) {
          if (signal && signal.aborted) throw makeAbortError();
          yield batch;
        }
        completed = true;
        stats.completed += 1;
        return;
      }

      if (script.gate) {
        await (typeof script.gate === 'function' ? script.gate(request, { signal }) : script.gate);
      }
      if (signal && signal.aborted) throw makeAbortError();
      if (script.errorCode && script.errorAfterBatch === undefined) {
        throw codedError(script.errorCode);
      }

      const items = Array.isArray(script.items) ? script.items : [];
      const chunkSize = Number.isSafeInteger(script.chunkSize) && script.chunkSize > 0
        ? script.chunkSize
        : Math.max(1, items.length);
      const chunks = chunkItems(items, chunkSize);

      for (let index = 0; index < chunks.length; index += 1) {
        if (script.beforeBatch) {
          await script.beforeBatch({
            request,
            signal,
            batchIndex: index,
            batchCount: chunks.length
          });
        }
        if (signal && signal.aborted) throw makeAbortError();

        if (script.errorCode && script.errorAfterBatch === index) {
          throw codedError(script.errorCode);
        }

        yield {
          protocolVersion: SUBTITLE_SOURCE_PROTOCOL_VERSION,
          requestId: request.requestId,
          contentId: request.contentId,
          contentVersion: request.contentVersion,
          sequence: index,
          final: index === chunks.length - 1,
          items: chunks[index]
        };
      }
      completed = true;
      stats.completed += 1;
    } catch (error) {
      if (error && error.name === 'AbortError') {
        stats.aborted += 1;
        abortAccounted = true;
      } else {
        stats.failed += 1;
      }
      throw error;
    } finally {
      if (!completed && !abortAccounted && signal && signal.aborted) stats.aborted += 1;
    }
  }

  return {
    load,
    push(script) {
      queue.push({ ...script, consumed: false });
    },
    getCalls() {
      return calls.map((call) => ({ ...call, request: { ...call.request } }));
    },
    getStats() {
      return { ...stats };
    }
  };
}
