export class BlockIdentityRegistry {
  constructor(options = {}) {
    this.prefix = String(options.prefix || "x-block").replaceAll(/[^a-zA-Z0-9_-]/g, "") || "x-block";
    this.identities = new WeakMap();
    this.nextId = 0;
  }

  idFor(block) {
    if (!block || (typeof block !== "object" && typeof block !== "function")) {
      throw new TypeError("A block object is required");
    }
    const existing = this.identities.get(block);
    if (existing) return existing;
    const id = `${this.prefix}-${++this.nextId}`;
    this.identities.set(block, id);
    return id;
  }

  release(block) {
    return this.identities.delete(block);
  }
}
