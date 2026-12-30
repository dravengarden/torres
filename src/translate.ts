import { SHORT_CHARS } from "./key.ts";
import { randomBytes } from "node:crypto";
import { instructions, type PromptUnit, ReplyReader, requestInput, type Style } from "./prompt.ts";
import type { Effort, Provider, Usage } from "./provider.ts";
import { estimateTokens } from "./segment.ts";
import { validate } from "./validate.ts";

export interface BatchUnit extends PromptUnit {
  id: string;
}

export type BatchEvent =
  /** Provisional text of a block, to be replaced by its result. */
  | { type: "delta"; id: string; text: string }
  | { type: "verified"; id: string; translation: string }
  | { type: "unverified"; id: string; translation: string | null; reason: string }
  | { type: "usage"; usage: Usage | null };

export interface Route {
  provider: Provider;
  model: string;
  effort: Effort;
}

/** Chinese needs at most about as many tokens as its English source; the rest
 * covers markers and, when enabled, reasoning. */
export function outputCap(units: readonly PromptUnit[], effort: Effort): number {
  const source = units.reduce((sum, unit) => sum + estimateTokens(unit.source), 0);
  return source * 2 + units.length * 24 + (effort === "none" ? 200 : 4000);
}

/** One provider request. Every unit gets exactly one result; a provider error
 * is thrown after the results that were already complete. */
export async function* translateBatch(
  route: Route,
  style: Style,
  units: readonly BatchUnit[],
  {
    signal,
    cachePrefix,
    firstText,
    overflow = "",
  }: { signal?: AbortSignal; cachePrefix?: "30m"; firstText?: () => void; overflow?: string } = {},
): AsyncGenerator<BatchEvent> {
  const code = randomBytes(3).toString("hex");
  const reader = new ReplyReader(code, units.length);
  const open = new Set(units.keys());
  const held = new Map<number, string>();
  let shifted = false;
  function* receive(index: number, translation: string): Generator<BatchEvent> {
    const unit = units[index]!;
    const check = validate(unit.kind, unit.source, translation, style.targetLang);
    shifted ||= check.anchorMismatch;
    const unchanged =
      unit.previous &&
      unit.previous.translation.trim() === translation &&
      unit.previous.source.replace(/\s+/g, "") !== unit.source.replace(/\s+/g, "");
    const reason = unchanged ? "the translation ignores the change" : check.reason;
    if (!reason && unit.source.length <= SHORT_CHARS && check.unprotected) {
      held.set(index, translation);
      return;
    }
    open.delete(index);
    yield reason
      ? { type: "unverified", id: unit.id, translation, reason }
      : { type: "verified", id: unit.id, translation };
  }
  const tail = new AbortController();
  const stream = route.provider.stream({
    model: route.model,
    effort: route.effort,
    instructions: instructions(style),
    ...(cachePrefix ? { cachePrefix } : {}),
    input: overflow + requestInput(code, units),
    maxOutputTokens: outputCap(units, route.effort),
    signal: signal ? AbortSignal.any([signal, tail.signal]) : tail.signal,
  });
  const iterator = stream[Symbol.asyncIterator]();
  const timeout = Promise.withResolvers<null>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    timeout.resolve(null);
    tail.abort();
  };
  let usage: Usage | null = null;
  let truncated = false;
  try {
    while (!tail.signal.aborted) {
      const next = iterator.next();
      const item = reader.ended ? await Promise.race([next, timeout.promise]) : await next;
      if (!item || item.done || tail.signal.aborted) break;
      const event = item.value;
      if (event.type === "done") {
        usage = event.usage;
        truncated = event.truncated;
        if (!truncated) {
          for (const reply of reader.finish()) {
            if (reply.type === "block") yield* receive(reply.index, reply.text);
          }
          if (reader.complete && !shifted)
            for (const [index, translation] of held) {
              open.delete(index);
              yield { type: "verified", id: units[index]!.id, translation };
            }
        }
        break;
      }
      if (event.text && firstText) {
        firstText();
        firstText = undefined;
      }
      const replies = reader.push(event.text);
      if (reader.ended) {
        if (reader.trailing > 256) stop();
        else timer ??= setTimeout(stop, 5000);
      }
      for (const reply of replies) {
        if (reply.type === "delta")
          yield { type: "delta", id: units[reply.index]!.id, text: reply.text };
        else if (reply.type === "block") yield* receive(reply.index, reply.text);
      }
    }
  } catch (error) {
    if (!tail.signal.aborted) throw error;
  } finally {
    clearTimeout(timer);
    // A provider can ignore abort or throw from its cleanup. Neither may hold
    // up accepted blocks or turn our own cutoff into a provider failure.
    if (tail.signal.aborted)
      void Promise.resolve()
        .then(() => iterator.return?.())
        .catch(() => {});
    else await iterator.return?.();
  }
  yield { type: "usage", usage };
  for (const index of open)
    yield {
      type: "unverified",
      id: units[index]!.id,
      translation: null,
      reason: truncated
        ? "the reply was cut off"
        : shifted && held.has(index)
          ? "possible block shift"
          : "missing from the reply",
    };
}
