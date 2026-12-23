import type { Usage } from "../src/provider.ts";
import type { EditCase } from "./cases.ts";
import { TRAPS } from "./traps.ts";

export interface RequestRecord {
  arm: string;
  effort: string;
  units: number;
  firstTextMs?: number;
  firstVerifiedMs?: number;
  totalMs?: number;
  usage?: Usage;
  usd?: number;
  error?: string;
}

export interface UnitRecord {
  id: string;
  arm: string;
  effort: string;
  source: string;
  translation: string | null;
  reason: string | null;
  previous?: { source: string; translation: string };
}

/** Edit distance over characters, divided by the longer length. */
export function drift(a: string, b: string): number {
  if (a === b) return 0;
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++)
      next.push(
        Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)),
      );
    row = next;
  }
  return row[b.length]! / Math.max(a.length, b.length, 1);
}

const mean = (values: readonly number[]) =>
  values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : Number.NaN;
const quantile = (values: readonly (number | undefined)[], q: number) => {
  const sorted = values.filter((value) => value !== undefined).toSorted((a, b) => a - b);
  return sorted.length ? Math.round(sorted[Math.floor(q * (sorted.length - 1))]!) : Number.NaN;
};

export const trapPassed = (index: number, translation: string): boolean => {
  const trap = TRAPS[index]!;
  return trap.expect.test(translation) && !trap.reject?.test(translation);
};

export function summarize(
  cases: readonly EditCase[],
  requests: readonly RequestRecord[],
  units: readonly UnitRecord[],
): string {
  const rows = [
    "| Effort | Arm | Units | Rejected | Drift | Traps | First text p50/p95 ms | First verified p50/p95 ms | Input (cached) | Output (reasoning) | USD |",
    "|---|---|---|---|---|---|---|---|---|---|---|",
  ];
  const real = cases.filter((c) => !c.id.startsWith("trap-"));
  const change = mean(real.map((c) => drift(c.old.source, c.new.source)));
  const groups = [...new Set(requests.map((r) => `${r.effort}\0${r.arm}`))];
  const old = new Map(
    units
      .filter((unit) => unit.arm === "old" && !unit.reason)
      .map((unit) => [`${unit.effort}\0${unit.id}`, unit.translation!]),
  );
  for (const group of groups) {
    const [effort, arm] = group.split("\0");
    const mine = units.filter((unit) => unit.effort === effort && unit.arm === arm);
    const calls = requests.filter((r) => r.effort === effort && r.arm === arm);
    const verified = mine.filter((unit) => !unit.reason);
    const drifts = verified.flatMap((unit) => {
      const before = old.get(`${effort}\0${unit.id}`);
      return arm === "old" || !before || unit.id.startsWith("trap-")
        ? []
        : [drift(before, unit.translation!)];
    });
    const traps = mine.filter((unit) => unit.id.startsWith("trap-") && arm !== "old");
    const passed = traps.filter(
      (unit) => !unit.reason && trapPassed(Number(unit.id.slice(5)), unit.translation!),
    );
    const sum = (pick: (usage: Usage) => number) =>
      calls.reduce((total, call) => total + (call.usage ? pick(call.usage) : 0), 0);
    rows.push(
      `| ${[
        effort,
        arm,
        mine.length,
        `${mine.length - verified.length} (${(100 * (1 - verified.length / Math.max(1, mine.length))).toFixed(1)}%)`,
        drifts.length ? mean(drifts).toFixed(3) : "-",
        traps.length ? `${passed.length}/${traps.length}` : "-",
        `${quantile(
          calls.map((c) => c.firstTextMs),
          0.5,
        )}/${quantile(
          calls.map((c) => c.firstTextMs),
          0.95,
        )}`,
        `${quantile(
          calls.map((c) => c.firstVerifiedMs),
          0.5,
        )}/${quantile(
          calls.map((c) => c.firstVerifiedMs),
          0.95,
        )}`,
        `${sum((u) => u.input)} (${sum((u) => u.cachedInput)})`,
        `${sum((u) => u.output)} (${sum((u) => u.reasoning)})`,
        calls.reduce((total, call) => total + (call.usd ?? 0), 0).toFixed(4),
      ].join(" | ")} |`,
    );
  }
  const errors = requests.filter((request) => request.error);
  return [
    ...rows,
    "",
    `Mean change of the sources: ${change.toFixed(3)}. Failed requests: ${errors.length}${errors.length ? ` (${[...new Set(errors.map((e) => e.error))].join("; ")})` : ""}.`,
  ].join("\n");
}
