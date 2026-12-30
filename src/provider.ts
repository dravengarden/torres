export type Effort = "none" | "low" | "medium";

export interface ModelRequest {
  model: string;
  effort: Effort;
  /** Optional retention hint for the instructions alone. */
  cachePrefix?: "30m";
  instructions: string;
  input: string;
  maxOutputTokens: number;
  signal?: AbortSignal;
}

/** Tokens as the provider bills them. `input` includes `cachedInput`, and
 * `output` includes `reasoning`. */
export interface Usage {
  input: number;
  cachedInput: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
}

export type ModelEvent =
  | { type: "delta"; text: string }
  /** Always last. `usage` is null when the provider did not report it. */
  | { type: "done"; truncated: boolean; usage: Usage | null };

export type FailureCode =
  | "authentication"
  | "quota"
  | "rate_limited"
  | "rejected"
  | "unavailable"
  | "interrupted";

/** `started` is false only when the provider certainly did no paid work. */
export class ProviderError extends Error {
  readonly code: FailureCode;
  readonly started: boolean;
  readonly retryAfterMs: number | undefined;
  constructor(code: FailureCode, message: string, started: boolean, retryAfterMs?: number) {
    super(message);
    this.code = code;
    this.started = started;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface Provider {
  readonly id: string;
  /** Whether `maxOutputTokens` is enforced, so that a budget can be hard. */
  readonly enforcesOutputCap: boolean;
  stream(request: ModelRequest): AsyncIterable<ModelEvent>;
}

export interface Price {
  input: number;
  cachedInput: number;
  cacheWrite: number;
  output: number;
}

export const costUsd = (usage: Usage, price: Price): number =>
  ((usage.input - usage.cachedInput - usage.cacheWrite) * price.input +
    usage.cachedInput * price.cachedInput +
    usage.cacheWrite * price.cacheWrite +
    usage.output * price.output) /
  1e6;
