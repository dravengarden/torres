import {
  type FailureCode,
  type ModelEvent,
  type ModelRequest,
  type Provider,
  ProviderError,
  type Usage,
} from "./provider.ts";
import { sseJson } from "./sse.ts";

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

function usageOf(value: unknown): Usage | null {
  if (typeof value !== "object" || value === null) return null;
  const usage = record(value);
  const input = record(usage.input_tokens_details);
  return {
    input: count(usage.input_tokens),
    cachedInput: count(input.cached_tokens),
    cacheWrite: count(input.cache_write_tokens),
    output: count(usage.output_tokens),
    reasoning: count(record(usage.output_tokens_details).reasoning_tokens),
  };
}

function httpFailure(status: number, code: string): FailureCode {
  if (status === 401 || status === 403) return "authentication";
  if (code === "insufficient_quota") return "quota";
  if (status === 429) return "rate_limited";
  return status >= 500 ? "unavailable" : "rejected";
}

/** The Responses API of one fixed origin. The key goes nowhere else: redirects
 * are refused, and error messages carry the provider's code, never its text. */
export function openaiProvider(options: {
  apiKey: string;
  baseUrl?: string;
  idleTimeoutMs?: number;
}): Provider {
  const endpoint = `${(options.baseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "")}/responses`;
  const idleMs = options.idleTimeoutMs ?? 30_000;
  return {
    id: "openai",
    enforcesOutputCap: true,
    async *stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
      const idle = new AbortController();
      let timer = setTimeout(() => idle.abort(), idleMs);
      const signal = request.signal ? AbortSignal.any([request.signal, idle.signal]) : idle.signal;
      try {
        let response: Response;
        try {
          response = await fetch(endpoint, {
            method: "POST",
            redirect: "error",
            signal,
            headers: {
              authorization: `Bearer ${options.apiKey}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              model: request.model,
              ...(request.cachePrefix
                ? {
                    prompt_cache_options: { mode: "explicit", ttl: request.cachePrefix },
                    input: [
                      {
                        role: "developer",
                        content: [
                          {
                            type: "input_text",
                            text: request.instructions,
                            prompt_cache_breakpoint: { mode: "explicit" },
                          },
                        ],
                      },
                      { role: "user", content: [{ type: "input_text", text: request.input }] },
                    ],
                  }
                : { instructions: request.instructions, input: request.input }),
              reasoning: { effort: request.effort },
              max_output_tokens: request.maxOutputTokens,
              stream: true,
              store: false,
            }),
          });
        } catch {
          // The request may have arrived before the connection failed.
          throw new ProviderError("unavailable", "no response from the provider", true);
        }
        if (!response.ok || !response.body) {
          const body = record(await response.json().catch(() => null));
          const code = String(record(body.error).code ?? "");
          const wait = Number(response.headers.get("retry-after"));
          throw new ProviderError(
            httpFailure(response.status, code),
            `HTTP ${response.status}${/^[\w.-]{1,60}$/.test(code) ? ` ${code}` : ""}`,
            response.status >= 500,
            wait > 0 ? wait * 1000 : undefined,
          );
        }
        for await (const value of sseJson(response.body)) {
          clearTimeout(timer);
          timer = setTimeout(() => idle.abort(), idleMs);
          const event = record(value);
          if (event.type === "response.output_text.delta") {
            if (typeof event.delta === "string") yield { type: "delta", text: event.delta };
          } else if (event.type === "response.completed" || event.type === "response.incomplete") {
            yield {
              type: "done",
              truncated: event.type === "response.incomplete",
              usage: usageOf(record(event.response).usage),
            };
            return;
          } else if (event.type === "response.failed" || event.type === "error") {
            const error = record(record(event.response).error ?? event);
            const code = String(error.code ?? "");
            throw new ProviderError(
              code === "rate_limit_exceeded" ? "rate_limited" : "unavailable",
              `provider failure${/^[\w.-]{1,60}$/.test(code) ? ` ${code}` : ""}`,
              true,
            );
          }
        }
        throw new ProviderError("interrupted", "the reply ended early", true);
      } catch (error) {
        if (error instanceof ProviderError) throw error;
        throw new ProviderError("interrupted", "the reply was interrupted", true);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
