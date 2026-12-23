import { randomBytes } from "node:crypto";
import { instructions, type PromptUnit, ReplyReader, requestInput, type Style } from "./prompt.ts";
import type { Effort, Provider, Usage } from "./provider.ts";
import { estimateTokens } from "./segment.ts";
import { rejection } from "./validate.ts";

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
  signal?: AbortSignal,
): AsyncGenerator<BatchEvent> {
  const code = randomBytes(3).toString("hex");
  const reader = new ReplyReader(code, units.length);
  const open = new Set(units.keys());
  const settle = (index: number, translation: string): BatchEvent => {
    const unit = units[index]!;
    open.delete(index);
    const unchanged =
      unit.previous &&
      unit.previous.translation.trim() === translation &&
      unit.previous.source.replace(/\s+/g, "") !== unit.source.replace(/\s+/g, "");
    const reason = unchanged
      ? "the translation ignores the change"
      : rejection(unit.kind, unit.source, translation, style.targetLang);
    return reason
      ? { type: "unverified", id: unit.id, translation, reason }
      : { type: "verified", id: unit.id, translation };
  };
  for await (const event of route.provider.stream({
    model: route.model,
    effort: route.effort,
    instructions: instructions(style),
    input: requestInput(code, units),
    maxOutputTokens: outputCap(units, route.effort),
    ...(signal ? { signal } : {}),
  })) {
    if (event.type === "delta") {
      for (const reply of reader.push(event.text)) {
        if (reply.type === "delta")
          yield { type: "delta", id: units[reply.index]!.id, text: reply.text };
        else if (reply.type === "block") yield settle(reply.index, reply.text);
      }
    } else {
      if (!event.truncated)
        for (const reply of reader.finish()) {
          if (reply.type === "block") yield settle(reply.index, reply.text);
        }
      yield { type: "usage", usage: event.usage };
      for (const index of open)
        yield {
          type: "unverified",
          id: units[index]!.id,
          translation: null,
          reason: event.truncated ? "the reply was cut off" : "missing from the reply",
        };
    }
  }
}
