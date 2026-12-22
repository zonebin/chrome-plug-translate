export class TrustError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TrustError';
    this.code = code;
  }
}

export function trustError(code, message) {
  return new TrustError(code, message);
}
