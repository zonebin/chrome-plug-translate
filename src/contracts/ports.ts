export interface Clock {
  now(): number;
}

export interface CancellationSignal {
  readonly isCancelled: boolean;
  readonly reason: string | null;
  subscribe(listener: (reason: string) => void): () => void;
}

export interface CancellationSource {
  readonly signal: CancellationSignal;
  cancel(reason: string): void;
}

export interface KeyValueStore {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface RequestSpec {
  readonly url: string;
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | null;
  readonly signal: CancellationSignal;
}

export interface ResponseEnvelope {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyText: string;
}

export interface RequestTransport {
  send(request: RequestSpec): Promise<ResponseEnvelope>;
}

export interface IdGenerator {
  next(prefix?: string): string;
}

export interface RandomSource {
  nextUnit(): number;
}
