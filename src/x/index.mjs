export { XArticleController } from "./controller.mjs";
export { createDomArticleHost, LEGACY_X_ARTICLE_SELECTORS } from "./host.mjs";
export { BlockIdentityRegistry } from "./identity.mjs";
export {
  DEFAULT_X_BUDGETS,
  createXTranslationPolicy,
  legacyEnglishTextPredicate
} from "./policy.mjs";
export { XDomTranslationRenderer } from "./renderer.mjs";
export {
  normalizeSourceText,
  sourceContentVersion,
  validateSettingsSnapshot
} from "./version.mjs";
