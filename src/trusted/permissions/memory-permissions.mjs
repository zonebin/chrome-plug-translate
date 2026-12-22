function assertOriginList(origins) {
  if (!Array.isArray(origins) || origins.length === 0) {
    throw new TypeError('Permission origins must be a non-empty array.');
  }
  for (const origin of origins) {
    if (typeof origin !== 'string' || origin.length === 0) {
      throw new TypeError('Permission origins must be non-empty strings.');
    }
  }
}

export function createMemoryPermissions(options = {}) {
  const { initialOrigins = [], onRequest = undefined } = options;
  if (!Array.isArray(initialOrigins)) {
    throw new TypeError('initialOrigins must be an array.');
  }
  for (const origin of initialOrigins) {
    if (typeof origin !== 'string' || origin.length === 0) {
      throw new TypeError('Permission origins must be non-empty strings.');
    }
  }
  const granted = new Set(initialOrigins);
  const calls = { contains: [], request: [], remove: [] };

  const api = {
    async contains({ origins }) {
      assertOriginList(origins);
      calls.contains.push([...origins]);
      return origins.every((origin) => granted.has(origin));
    },
    async request({ origins }) {
      assertOriginList(origins);
      calls.request.push([...origins]);
      let allowed = true;
      if (typeof onRequest === 'function') {
        allowed = Boolean(await onRequest([...origins]));
      }
      if (allowed) {
        for (const origin of origins) granted.add(origin);
      }
      return allowed;
    },
    async remove({ origins }) {
      assertOriginList(origins);
      calls.remove.push([...origins]);
      let removed = false;
      for (const origin of origins) {
        if (granted.delete(origin)) removed = true;
      }
      return removed;
    },
  };

  return {
    api,
    calls,
    grant(origin) {
      granted.add(origin);
    },
    revoke(origin) {
      granted.delete(origin);
    },
    grantedOrigins() {
      return [...granted];
    },
  };
}
