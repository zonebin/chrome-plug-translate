import { applyElementLanguage } from "../locales/catalog.mjs";
import {
  QuietRegion,
  StatusRegion,
  createButton,
  createElement,
  replaceWithText
} from "../ui/index.mjs";

function insertAfter(reference, node) {
  if (typeof reference.after === "function") {
    reference.after(node);
    return;
  }
  reference.parentNode.insertBefore(node, reference.nextSibling);
}

export class XDomTranslationRenderer {
  constructor({ document, labels, interfaceLanguage = "en" }) {
    if (!document || typeof document.createElement !== "function") {
      throw new TypeError("A document is required");
    }
    const required = ["pending", "running", "failed", "retry", "retryLabel"];
    if (!labels || required.some((key) => typeof labels[key] !== "string" || !labels[key])) {
      throw new TypeError(`Renderer labels require: ${required.join(", ")}`);
    }
    this.document = document;
    this.labels = Object.freeze({ ...labels });
    this.interfaceLanguage = String(interfaceLanguage || "en");
  }

  mount({ block, blockId, sourceVersion, settingsVersion, targetLanguage, onRetry }) {
    const surface = createElement(this.document, "div", {
      className: "x-translate-node x-translate-surface ext-ui",
      attributes: {
        "data-x-translate-owned": "true",
        "data-x-translate-for": blockId,
        "data-x-translate-source": sourceVersion,
        "data-x-translate-settings": settingsVersion
      }
    });
    const textElement = createElement(this.document, "p", {
      className: "x-translate-text"
    });
    textElement.hidden = true;
    const pendingRegion = new QuietRegion(this.document, {
      className: "x-translate-progress"
    });
    pendingRegion.element.hidden = true;
    const failureRegion = new StatusRegion(this.document, {
      className: "x-translate-failure"
    });
    failureRegion.element.setAttribute("data-tone", "error");
    failureRegion.element.hidden = true;
    const retryButton = createButton({
      document: this.document,
      label: this.labels.retry,
      accessibleName: this.labels.retryLabel,
      className: "x-translate-retry",
      onClick: () => onRetry({ blockId, sourceVersion, settingsVersion })
    });
    retryButton.hidden = true;
    applyElementLanguage(pendingRegion.element, this.interfaceLanguage);
    applyElementLanguage(failureRegion.element, this.interfaceLanguage);
    applyElementLanguage(retryButton, this.interfaceLanguage);
    surface.append(textElement, pendingRegion.element, failureRegion.element, retryButton);

    let destroyed = false;
    let currentText = "";
    let currentState = "queued";
    const view = {
      element: surface,
      update: (state) => {
        if (destroyed) return;
        currentState = state.state;
        surface.setAttribute("data-x-translate-state", currentState);
        applyElementLanguage(textElement, targetLanguage);

        const translated = currentState === "translated";
        const failed = currentState === "failed";
        const working = currentState === "running";
        textElement.hidden = !translated;
        pendingRegion.element.hidden = !working;
        failureRegion.element.hidden = !failed;
        retryButton.hidden = !failed;

        if (translated) {
          const next = String(state.translatedText ?? "");
          if (currentText !== next) {
            currentText = next;
            replaceWithText(this.document, textElement, next);
          }
        } else if (currentText) {
          currentText = "";
          replaceWithText(this.document, textElement, "");
        }

        if (working) pendingRegion.update(this.labels.running);
        else pendingRegion.clear();
        if (failed) failureRegion.update(String(state.failureText || this.labels.failed));
        else failureRegion.clear();
      },
      destroy: () => {
        if (destroyed) return;
        destroyed = true;
        pendingRegion.clear();
        failureRegion.clear();
        if (typeof surface.remove === "function") surface.remove();
        else surface.parentNode?.removeChild(surface);
      }
    };

    insertAfter(block, surface);
    view.update({ state: "queued" });
    return view;
  }
}
