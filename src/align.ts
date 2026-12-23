import { reordered } from "./protected.ts";

const tokens = (text: string) => text.match(/[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) ?? [];

/** Shared word pairs (Dice), 0 to 1; cheap enough for every candidate. */
export function similarity(a: string, b: string): number {
  if (a === b) return 1;
  const pairs = (text: string) => {
    const words = tokens(text);
    return words.length < 2 ? words : words.slice(1).map((word, i) => `${words[i]} ${word}`);
  };
  const left = pairs(a);
  const right = new Map<string, number>();
  const other = pairs(b);
  for (const pair of other) right.set(pair, (right.get(pair) ?? 0) + 1);
  let shared = 0;
  for (const pair of left) {
    const count = right.get(pair) ?? 0;
    if (count) {
      shared++;
      right.set(pair, count - 1);
    }
  }
  return left.length + other.length ? (2 * shared) / (left.length + other.length) : 0;
}

export const MIN_SIMILARITY = 0.5;

export interface Alignable {
  key: string;
  kind: string;
  source: string;
}

/** For each new unit without an exact match, the old unit it was edited from.
 * Units pair in order between unchanged neighbours, one to one; when two old
 * units fit about equally well the new one is translated afresh. */
export function alignEdits(
  before: readonly Alignable[],
  after: readonly Alignable[],
): Map<number, number> {
  const oldAt = new Map<string, number[]>();
  before.forEach((unit, i) => oldAt.set(unit.key, [...(oldAt.get(unit.key) ?? []), i]));
  const kept = new Set(after.map((unit) => unit.key));
  const edits = new Map<number, number>();
  const gap = (from: number, to: number, oldFrom: number, oldTo: number) => {
    let next = oldFrom;
    for (let i = from; i < to; i++) {
      const unit = after[i]!;
      if (oldAt.has(unit.key)) continue;
      const scores: { at: number; score: number }[] = [];
      for (let j = next; j < oldTo; j++) {
        const old = before[j]!;
        if (kept.has(old.key) || old.kind !== unit.kind) continue;
        const score = similarity(old.source, unit.source);
        if (score >= MIN_SIMILARITY) scores.push({ at: j, score });
      }
      scores.sort((a, b) => b.score - a.score);
      const [best, second] = scores;
      if (!best || (second && best.score - second.score < 0.1)) continue;
      next = best.at + 1;
      if (!reordered(before[best.at]!.source, unit.source)) edits.set(i, best.at);
    }
  };
  let start = 0;
  let oldStart = 0;
  after.forEach((unit, i) => {
    const anchor = oldAt.get(unit.key)?.find((at) => at >= oldStart);
    if (anchor === undefined) return;
    gap(start, i, oldStart, anchor);
    start = i + 1;
    oldStart = anchor + 1;
  });
  gap(start, after.length, oldStart, before.length);
  return edits;
}
