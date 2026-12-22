import { normalizeSourceText } from "./version.mjs";

export const LEGACY_X_ARTICLE_SELECTORS = Object.freeze({
  container: '[data-testid="twitterArticleRichTextView"]',
  blocks: [
    ".longform-unstyled",
    ".longform-header",
    ".longform-blockquote"
  ].join(", ")
});

function elementFromNode(node) {
  if (!node) return null;
  if (node.nodeType === 1) return node;
  return node.parentElement ?? null;
}

function safeContains(container, node) {
  return Boolean(container && node && typeof container.contains === "function" && container.contains(node));
}

export function createDomArticleHost({
  document,
  selectors = LEGACY_X_ARTICLE_SELECTORS,
  MutationObserverConstructor = globalThis.MutationObserver,
  ownedAttribute = "data-x-translate-owned"
}) {
  if (!document || typeof document.querySelector !== "function") {
    throw new TypeError("A document is required");
  }
  if (!selectors?.container || !selectors?.blocks) {
    throw new TypeError("Container and block selectors are required");
  }

  const ownedSelector = `[${ownedAttribute}="true"]`;

  function isOwnedNode(node) {
    const element = elementFromNode(node);
    if (!element) return false;
    try {
      if (element.hasAttribute?.(ownedAttribute)) return true;
      return Boolean(element.closest?.(ownedSelector));
    } catch {
      return false;
    }
  }

  function closest(node, selector) {
    const element = elementFromNode(node);
    if (!element || typeof element.closest !== "function") return null;
    try {
      return element.closest(selector);
    } catch {
      return null;
    }
  }

  return {
    findContainer() {
      return document.querySelector(selectors.container);
    },

    queryBlocks(container) {
      try {
        if (!container || typeof container.querySelectorAll !== "function") {
          return { ok: false, reason: "container-unavailable" };
        }
        return {
          ok: true,
          blocks: Array.from(container.querySelectorAll(selectors.blocks))
            .filter((block) => !isOwnedNode(block))
        };
      } catch {
        return { ok: false, reason: "block-query-failed" };
      }
    },

    blocksWithin(node, container) {
      const element = elementFromNode(node);
      if (!element || !safeContains(container, element)) return { ok: true, blocks: [] };
      const found = [];
      try {
        const closestBlock = element.closest?.(selectors.blocks);
        if (closestBlock && !isOwnedNode(closestBlock) && safeContains(container, closestBlock)) {
          found.push(closestBlock);
        }
        for (const block of element.querySelectorAll?.(selectors.blocks) ?? []) {
          if (!found.includes(block) && !isOwnedNode(block) && safeContains(container, block)) {
            found.push(block);
          }
        }
        return { ok: true, blocks: found };
      } catch {
        return { ok: false, reason: "block-query-failed" };
      }
    },

    closestBlock(node, container) {
      const block = closest(node, selectors.blocks);
      return block && safeContains(container, block) ? block : null;
    },

    isInArticle(block, container) {
      return safeContains(container, block);
    },

    isBlockConnected(block) {
      return Boolean(block?.isConnected);
    },

    isContainerConnected(container) {
      return Boolean(container?.isConnected);
    },

    isEligible(block) {
      try {
        if (!block || !block.isConnected) return false;
        if (isOwnedNode(block)) return false;
        if (block.closest?.('[aria-hidden="true"], [contenteditable="true"]')) return false;
        if (block.querySelector?.(ownedSelector)) return false;
        return true;
      } catch {
        return false;
      }
    },

    readText(block) {
      try {
        return normalizeSourceText(block?.textContent);
      } catch {
        return "";
      }
    },

    isOwnedNode,

    isOwnedMutation(mutation) {
      if (isOwnedNode(mutation.target)) return true;
      const changedNodes = [
        ...(mutation.addedNodes ? Array.from(mutation.addedNodes) : []),
        ...(mutation.removedNodes ? Array.from(mutation.removedNodes) : [])
      ];
      return Boolean(changedNodes.length) && changedNodes.every((node) => isOwnedNode(node));
    },

    observe(container, onMutations) {
      if (typeof MutationObserverConstructor !== "function") return null;
      let observer;
      try {
        observer = new MutationObserverConstructor((mutations) => onMutations(mutations));
        observer.observe(container, {
          childList: true,
          characterData: true,
          subtree: true
        });
      } catch {
        return null;
      }
      return {
        disconnect() {
          try {
            observer.disconnect();
          } catch {
            // Disconnecting must not affect the host page.
          }
        }
      };
    }
  };
}
