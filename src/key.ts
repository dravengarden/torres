import { createHash } from "node:crypto";
import type { Unit } from "./segment.ts";

/** Bump only when a change makes stored translations wrong. */
export const COMPATIBILITY_REVISION = 1;

export interface GlossaryEntry {
  term: string;
  note?: string;
  translation: string;
}

export const matchingGlossary = (
  source: string,
  glossary: readonly GlossaryEntry[],
): GlossaryEntry[] => {
  const text = source.toLowerCase();
  return glossary
    .filter((entry) => text.includes(entry.term.toLowerCase()))
    .toSorted((a, b) => (a.term < b.term ? -1 : a.term > b.term ? 1 : 0));
};

export const SHORT_CHARS = 40;

/** Short text means different things in different places ("Delivery"), so its
 * place is part of its identity. Longer prose explains itself. */
export function contextClass(unit: Unit): readonly string[] {
  if (unit.kind === "heading") return ["heading", ...unit.path];
  if (unit.source.length > SHORT_CHARS) return [];
  if (unit.kind === "cell") return ["cell", ...unit.path, unit.column ?? "", unit.rowLabel ?? ""];
  return ["short", ...unit.path];
}

export function translationKey(input: {
  owner: string;
  unit: Unit;
  targetLang: string;
  glossary: readonly GlossaryEntry[];
  styleRevision: number | string;
}): string {
  // A JSON array cannot be forged by text that contains a separator.
  const identity = JSON.stringify([
    input.owner,
    input.unit.source,
    input.targetLang,
    contextClass(input.unit),
    matchingGlossary(input.unit.source, input.glossary).map((e) => [e.term, e.translation]),
    input.styleRevision,
    COMPATIBILITY_REVISION,
  ]);
  return createHash("sha256").update(identity).digest("hex");
}
