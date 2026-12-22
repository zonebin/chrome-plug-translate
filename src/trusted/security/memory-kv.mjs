export function createMemoryKv(initial = {}) {
  if (initial === null || typeof initial !== 'object' || Array.isArray(initial)) {
    throw new TypeError('Initial data must be an object.');
  }
  const data = new Map();
  for (const [key, value] of Object.entries(initial)) {
    if (typeof key !== 'string' || typeof value !== 'string') {
      throw new TypeError('Memory KV stores string keys and serialized string values.');
    }
    data.set(key, value);
  }

  return {
    async getRaw(key) {
      return data.has(key) ? data.get(key) : null;
    },
    async compareAndSet(key, expectedRaw, nextRaw) {
      const current = data.has(key) ? data.get(key) : null;
      if (current !== expectedRaw) return false;
      if (nextRaw === null) {
        data.delete(key);
      } else {
        data.set(key, nextRaw);
      }
      return true;
    },
    async delete(key) {
      data.delete(key);
    },
    dump() {
      return Object.fromEntries(data);
    },
  };
}
