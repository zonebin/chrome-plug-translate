export function normalizeSourceText(value) {
  return String(value ?? "").replaceAll(/\s+/g, " ").trim();
}

function hashPart(value, seed) {
  let hash = seed >>> 0;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function sourceContentVersion(text) {
  const normalized = normalizeSourceText(text);
  const first = hashPart(normalized, 0x811c9dc5);
  const second = hashPart(normalized, 0x9e3779b9);
  return `text-v1:${normalized.length}:${first}${second}`;
}

export function validateSettingsSnapshot(settings) {
  if (!settings || typeof settings !== "object") {
    throw new TypeError("A settings snapshot is required");
  }
  if (typeof settings.enabled !== "boolean") {
    throw new TypeError("settings.enabled must be a boolean");
  }
  if (typeof settings.version !== "string" || !settings.version.trim()) {
    throw new TypeError("settings.version must be a non-empty string");
  }
  if (typeof settings.targetLanguage !== "string" || !settings.targetLanguage.trim()) {
    throw new TypeError("settings.targetLanguage must be a non-empty string");
  }
  return Object.freeze({
    enabled: settings.enabled,
    version: settings.version.trim(),
    targetLanguage: settings.targetLanguage.trim()
  });
}
