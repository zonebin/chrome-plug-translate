import type { Timer } from "./types.js";

export const createSystemTimer = (): Timer => ({
  schedule(delayMs: number, callback: () => void): () => void {
    const handle = setTimeout(callback, delayMs);
    return () => {
      clearTimeout(handle);
    };
  },
});
