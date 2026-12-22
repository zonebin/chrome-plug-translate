import test from "node:test";
import assert from "node:assert/strict";

import {
  MESSAGE_CATALOGS,
  applyElementLanguage,
  assertCatalogParity,
  createTranslator,
  directionForLanguage,
  interpolate,
  resolveUiLocale
} from "../../src/locales/index.mjs";
import { FakeDocument } from "./fake-dom.mjs";

test("message catalogs have matching keys and explicit language fallback", () => {
  assert.equal(assertCatalogParity(), true);
  assert.deepEqual(Object.keys(MESSAGE_CATALOGS), ["en", "zh"]);
  assert.equal(resolveUiLocale("zh-CN"), "zh");
  assert.equal(resolveUiLocale("en-GB"), "en");
  assert.equal(resolveUiLocale("fr-FR"), "en");
  assert.equal(resolveUiLocale("fr-FR", "zh"), "zh");

  const unknown = createTranslator("fr-FR", { fallbackLocale: "en" });
  assert.equal(unknown.locale, "en");
  assert.equal(unknown.requestedLocale, "fr-FR");
  assert.equal(unknown.usesFallback, true);
  assert.equal(unknown("common.retry"), "Retry");
  assert.equal(unknown.direction, "ltr");

  const chinese = createTranslator("zh-CN");
  assert.equal(chinese("common.retry"), "重试");
  assert.equal(chinese.locale, "zh");
  assert.equal(chinese.direction, "ltr");
});

test("interpolation is textual and leaves missing values empty", () => {
  assert.equal(interpolate("{count} items for {name}", { count: 3, name: "A" }), "3 items for A");
  assert.equal(interpolate("Hello {missing}!", {}), "Hello !");
  const payload = "<img src=x onerror=alert(1)>";
  assert.equal(interpolate("{value}", { value: payload }), payload);
});

test("target-language direction is independent from the UI locale", () => {
  assert.equal(directionForLanguage("ar"), "rtl");
  assert.equal(directionForLanguage("he-IL"), "rtl");
  assert.equal(directionForLanguage("zh-Hans"), "ltr");
  assert.equal(directionForLanguage("not a language", "rtl"), "rtl");

  const document = new FakeDocument();
  const text = document.createElement("p");
  applyElementLanguage(text, "ar", "<script>not markup</script>");
  assert.equal(text.getAttribute("lang"), "ar");
  assert.equal(text.getAttribute("dir"), "rtl");
  assert.equal(text.textContent, "<script>not markup</script>");
  assert.equal(text.childNodes.length, 1);
  assert.equal(text.childNodes[0].nodeType, 3);
});

test("script subtags control direction across BCP 47 RTL and LTR scripts", () => {
  for (const tag of [
    "az-Arab",
    "pa-Arab",
    "pa-Arab-PK",
    "en-Hebr",
    "syr-Syrc",
    "dv-Thaa",
    "nqo-Nkoo",
    "ff-Adlm",
    "rhg-Rohg",
    "ur_Aran"
  ]) {
    assert.equal(directionForLanguage(tag), "rtl", `expected RTL for ${tag}`);
  }
  assert.equal(directionForLanguage("ku-Latn"), "ltr");
  assert.equal(directionForLanguage("pa-Guru"), "ltr");
  assert.equal(directionForLanguage("en-x-arab"), "ltr");
});
