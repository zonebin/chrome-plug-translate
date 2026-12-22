import type {
  RequestSpec,
  RequestTransport,
  ResponseEnvelope,
} from "../../src/contracts/index.js";

export class RequestCancelledError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`Fake request was cancelled: ${reason}`);
    this.name = "RequestCancelledError";
    this.reason = reason;
  }
}

export class FakeRequestError extends Error {
  readonly code: string;

  constructor(code: string, message = "Fake request failed.") {
    super(message);
    this.name = "FakeRequestError";
    this.code = code;
  }
}

export interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

export const createDeferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
};

type QueuedOutcome =
  | { readonly kind: "response"; readonly response: ResponseEnvelope }
  | { readonly kind: "error"; readonly error: unknown }
  | { readonly kind: "deferred"; readonly deferred: Deferred<ResponseEnvelope> };

export class FakeRequestTransport implements RequestTransport {
  readonly #queue: QueuedOutcome[] = [];
  readonly #requests: RequestSpec[] = [];

  enqueueResponse(response: ResponseEnvelope): void {
    this.#queue.push({ kind: "response", response });
  }

  enqueueError(error: unknown): void {
    this.#queue.push({ kind: "error", error });
  }

  enqueueDeferred(): Deferred<ResponseEnvelope> {
    const deferred = createDeferred<ResponseEnvelope>();
    this.#queue.push({ kind: "deferred", deferred });
    return deferred;
  }

  get requests(): readonly RequestSpec[] {
    return [...this.#requests];
  }

  send(request: RequestSpec): Promise<ResponseEnvelope> {
    if (request.signal.isCancelled) {
      return Promise.reject(
        new RequestCancelledError(request.signal.reason ?? "cancelled"),
      );
    }

    this.#requests.push(request);
    const outcome = this.#queue.shift();
    if (!outcome) {
      return Promise.reject(new FakeRequestError("NO_QUEUED_OUTCOME"));
    }

    return new Promise<ResponseEnvelope>((resolve, reject) => {
      let settled = false;
      let unsubscribe = (): void => undefined;
      const settle = (callback: () => void): void => {
        if (settled) {
          return;
        }
        settled = true;
        unsubscribe();
        callback();
      };

      unsubscribe = request.signal.subscribe((reason) => {
        settle(() => reject(new RequestCancelledError(reason)));
      });

      if (settled) {
        return;
      }

      if (outcome.kind === "response") {
        settle(() => resolve(outcome.response));
      } else if (outcome.kind === "error") {
        settle(() => reject(outcome.error));
      } else {
        void outcome.deferred.promise.then(
          (response) => settle(() => resolve(response)),
          (error: unknown) => settle(() => reject(error)),
        );
      }
    });
  }
}
