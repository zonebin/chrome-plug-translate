# YouTube subtitle core contract

This directory contains the host-independent subtitle state machine. It has no DOM, Chrome, network, or timer dependency. The browser adapter owns media elements, DOM rendering, bridge listeners, and observers; it sends playback/visibility events into `createSubtitleCore` and applies emitted commands.

## Boundaries

- `src/youtube/source/` parses JSON3 or normalized cue records, validates field/timing/text constraints, enforces per-batch and per-session item/byte budgets, and yields identity-bound batches.
- `src/youtube/subtitles/timeline.mjs` sorts, repairs, deduplicates, groups, keys, and maps media time without retaining more than the current session document.
- `src/youtube/scheduling/decide.mjs` computes active sentence/word and optional auto-pause/repeat effects. It never starts a loop.
- `src/youtube/subtitles/core.mjs` owns session generations, visibility, settings snapshots, bounded session results, and stale-result rejection.
- `createFakeSubtitleSource` in `src/youtube/source/fake-source.mjs` is the test adapter. Production adapters may replace it without changing core contracts.

## Batch protocol

Every source request receives a correlation object with `protocolVersion`, `requestId`, `sessionId`, `sessionVersion`, `contentId`, `contentVersion`, and `loadGeneration`. Each yielded batch must contain:

```js
{
  protocolVersion: 1,
  requestId,
  contentId,
  contentVersion,
  sequence: 0, // contiguous from zero
  final: true,
  items: [{ start, end, text, words? }] // seconds; words items are { text, start, end }
}
```

The batch gate rejects wrong versions, identities, sequences, duplicate/stale batches, multiple final batches, invalid records, and cumulative item/byte limit overflows before core state changes. Truncated streams fail as `incomplete-source`; an empty final batch produces the observable `empty` state and never suppresses native captions.

## Lifecycle and invalidation

- `switchContent` starts a new session generation. Any source or translation callback from an older session is ignored.
- `setVisibility(false)` aborts the current source load, cancels pending translations, clears active output and native-caption suppression, and emits no periodic work while hidden. Showing the tab emits `load-required` when no document is loaded; it does not create a timer.
- `reportPlayback` is the only progress input. Paused playback does not schedule translations. Resuming or reaching a new active sentence schedules only from that event.
- `setSettingsSnapshot` increments public snapshot versions. A translation-affecting change uses a new `translationVersion` and clears session results. A settings-only change invalidates pending work and failure markers while preserving ready text generated under the same translation configuration.
- `destroy` invalidates every token, dispatches cancellation to existing subscribers, clears data, and removes subscribers.

## Commands and results

Subscribers receive `{ type: 'state', state }` only when observable state changes, plus:

- `media-pause`, `media-seek`, `media-play`: optional playback effects, only when auto-pause or repeat was explicitly enabled.
- `translation-request`: includes `requestId`, a correlation `token`, `key`, `sentenceIndex`, original `text`, and `start`/`end`. Tokens are correlation data, not authentication secrets; safety comes from checking the pending request and current session/settings/content generations.
- `translation-cancel`: contains affected `requestIds` and a reason after hide, disable, switch, settings change, host failure, or destroy.
- `load-required`: emitted after the page becomes eligible again; the adapter decides which source to invoke.

Pass back successful results with `{ requestId, token, text }`. Duplicate, unknown, forged, stale, content-mismatched, or wrong-generation tokens are rejected without storing text. Pass errors with `{ requestId, token, errorCode, retryable }`; the core stores a persistent failure marker but never retries automatically. `retryTranslation(key)` is the explicit manual retry path.

## Configuration

`createSubtitlePolicy` requires all limits and behavior thresholds explicitly. `createCompatibilityPolicy` holds the rules observed in the current `content.js` as configuration, not algorithm constants: grouping gap/size/terminators, fallback duration, word timing, go-lookahead, auto-pause windows, repeat margins, and progress hold. Callers may override every rule without changing the core. `createCompatibilityPolicy` still requires explicit `limits`; production capacity and byte budgets remain product/technical decisions.

The 5000-cue test and rapid-navigation tests use the same public API as future browser wiring and do not call network or DOM APIs.
