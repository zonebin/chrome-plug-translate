# X translation surface

This module owns only article observation, source versioning, lifecycle cancellation, failure and retry state, and text-only rendering. It does not read credentials, select a provider, call a network, or configure retries and timeouts.

## Integration contracts

- `translate(request)` accepts `{ requestId, blockId, sourceVersion, settingsVersion, targetLanguage, text, signal }` and resolves to `{ text }`. The network owner supplies validated, classified errors and owns timeout and retry policy.
- The host adapter exposes the article container and block selectors, reads source text, reports structural failure without repairing host DOM, and creates one `MutationObserver` scoped to the article container.
- The controller treats `settings.version` and `targetLanguage` as an indivisible snapshot. Changing enabled state or target language requires a new version; any snapshot change cancels old work and removes old failure markers before scanning again.
- The renderer receives the resolved interface language separately from the translation target language. Translated text receives the target language and direction; controls and status messages retain the interface language.
- `suspend()` and `resume()` are explicit lifecycle controls for tab visibility. `navigate()` and `destroy()` release observers, queued work, active job signals, and extension-owned nodes.
- A translation result is accepted only while its block, source version, settings version, target language, and request identity are still current. All rendered translated text enters through a text node.

The caller supplies all thresholds and classification rules through `createXTranslationPolicy`. `legacyEnglishTextPredicate` exists only to make the old English-only behavior explicit during migration; it is not a new product default.
