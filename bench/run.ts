// Fresh against incremental translation of real edits:
//   node bench/run.ts (--key-file <path> | --codex) [--limit 200] [--efforts none,low]
//     [--model gpt-6-luna] [--max-usd 1] [--concurrency 4] <git worktree>...
// The key is read from a private file and is never printed. --codex uses this
// user's Codex login instead; USD is then what the same tokens cost on the API.
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { openaiProvider } from "../src/openai.ts";
import { instructions } from "../src/prompt.ts";
import { costUsd, type Effort, type Price, type Provider, type Usage } from "../src/provider.ts";
import { estimateTokens, type Unit } from "../src/segment.ts";
import { type BatchUnit, outputCap, translateBatch } from "../src/translate.ts";
import { editCases } from "./cases.ts";
import { CodexLogin } from "./codex.ts";
import { summarize, type RequestRecord, type UnitRecord } from "./summary.ts";
import { TRAPS } from "./traps.ts";

/** Standard tier, USD per million tokens, read 2026-12-23. */
const PRICES: Record<string, Price> = {
  "gpt-6-luna": { input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5 },
};
const STYLE = { targetLang: "zh-CN", notes: "", glossary: [] };

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    "key-file": { type: "string" },
    codex: { type: "boolean", default: false },
    "base-url": { type: "string" },
    model: { type: "string", default: "gpt-6-luna" },
    efforts: { type: "string", default: "none,low" },
    limit: { type: "string", default: "200" },
    days: { type: "string", default: "45" },
    "max-usd": { type: "string", default: "1" },
    concurrency: { type: "string", default: "4" },
  },
});
if (!positionals.length) throw new Error("Pass at least one worktree");
const price = PRICES[values.model];
if (!price) throw new Error(`No price is known for ${values.model}`);
const codex = values.codex ? new CodexLogin(join(homedir(), ".codex"), values.model) : undefined;
const provider: Provider = codex ?? apiProvider(values["key-file"], values["base-url"]);
const maxUsd = Number(values["max-usd"]);
if (!(maxUsd > 0)) throw new Error("--max-usd must be positive");

function apiProvider(keyFile: string | undefined, baseUrl: string | undefined): Provider {
  if (!keyFile) throw new Error("Pass --key-file or --codex");
  if (statSync(keyFile).mode & 0o077) throw new Error("The key file must be private (chmod 600)");
  const apiKey = readFileSync(keyFile, "utf8").trim();
  if (!apiKey) throw new Error("The key file is empty");
  return openaiProvider({ apiKey, ...(baseUrl ? { baseUrl } : {}) });
}

const trapUnit = (source: string): Unit => ({
  index: 0,
  kind: "prose",
  source,
  from: 0,
  to: 0,
  linePrefix: "",
  path: [],
});
const cases = [
  ...editCases(positionals, Number(values.days), Number(values.limit)),
  ...TRAPS.map((trap, i) => ({
    id: `trap-${i}`,
    old: trapUnit(trap.old),
    new: trapUnit(trap.new),
  })),
];

let committedUsd = 0;
const requests: RequestRecord[] = [];
const units: UnitRecord[] = [];

/** About what the service sends at once. */
function batches(all: readonly BatchUnit[]): BatchUnit[][] {
  const out: BatchUnit[][] = [];
  let size = Number.POSITIVE_INFINITY;
  for (const unit of all) {
    const tokens = estimateTokens(unit.source);
    if (size + tokens > 700 || out.at(-1)!.length >= 16) {
      out.push([]);
      size = 0;
    }
    out.at(-1)!.push(unit);
    size += tokens;
  }
  return out;
}

async function translateAll(arm: string, effort: Effort, all: readonly BatchUnit[]) {
  const done = new Map<string, string>();
  const queue = batches(all);
  const worker = async () => {
    for (let batch = queue.shift(); batch; batch = queue.shift()) {
      // Reserve the worst case first, so the limit holds with parallel requests.
      const cap = outputCap(batch, effort);
      const prompt = batch.reduce(
        (sum, unit) =>
          sum +
          40 +
          estimateTokens(unit.source + unit.path.join("")) +
          (unit.previous
            ? estimateTokens(unit.previous.source) + estimateTokens(unit.previous.translation) * 2
            : 0),
        estimateTokens(instructions(STYLE)),
      );
      const reserved = (prompt * 1.5 * price!.cacheWrite + cap * price!.output) / 1e6;
      if (committedUsd + reserved > maxUsd) throw new Error(`Stopped at the $${maxUsd} limit`);
      committedUsd += reserved;
      const started = performance.now();
      const record: RequestRecord = { arm, effort, units: batch.length };
      let usage: Usage | null = null;
      try {
        for await (const event of translateBatch(
          { provider, model: values.model, effort },
          STYLE,
          batch,
        )) {
          const at = performance.now() - started;
          if (event.type === "delta") record.firstTextMs ??= at;
          else if (event.type === "usage") usage = event.usage;
          else {
            if (event.type === "verified") {
              record.firstVerifiedMs ??= at;
              done.set(event.id, event.translation);
            }
            const source = batch.find((unit) => unit.id === event.id)!;
            units.push({
              id: event.id,
              arm,
              effort,
              source: source.source,
              translation: event.translation,
              reason: event.type === "unverified" ? event.reason : null,
              ...(source.previous ? { previous: source.previous } : {}),
            });
          }
        }
      } catch (error) {
        record.error = error instanceof Error ? error.message : "failed";
      }
      record.totalMs = performance.now() - started;
      if (usage) {
        record.usage = usage;
        record.usd = costUsd(usage, price!);
        committedUsd += record.usd - reserved;
      }
      requests.push(record);
      if (record.error && /authentication|401|403|quota/.test(record.error))
        throw new Error(record.error);
    }
  };
  await Promise.all(Array.from({ length: Number(values.concurrency) }, worker));
  return done;
}

const asBatch = (id: string, unit: Unit): BatchUnit => ({
  id,
  kind: unit.kind,
  source: unit.source,
  path: unit.path,
  ...(unit.column ? { column: unit.column } : {}),
  ...(unit.rowLabel ? { rowLabel: unit.rowLabel } : {}),
});

let stopped: string | undefined;
try {
  for (const effort of values.efforts.split(",") as Effort[]) {
    const old = await translateAll(
      "old",
      effort,
      cases.map((c) => asBatch(c.id, c.old)),
    );
    const known = cases.filter((c) => old.has(c.id));
    await translateAll(
      "fresh",
      effort,
      known.map((c) => asBatch(c.id, c.new)),
    );
    await translateAll(
      "incremental",
      effort,
      known.map((c) => ({
        ...asBatch(c.id, c.new),
        previous: { source: c.old.source, translation: old.get(c.id)! },
      })),
    );
  }
} catch (error) {
  stopped = error instanceof Error ? error.message : String(error);
}
codex?.close();
const out = join(import.meta.dirname, "out");
mkdirSync(out, { recursive: true });
const name = join(out, `${values.model}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
writeFileSync(`${name}.json`, JSON.stringify({ cases, requests, units }, null, 1));
console.log(summarize(cases, requests, units));
console.log(`\nSpent at most $${committedUsd.toFixed(4)}. Details: ${name}.json`);
if (stopped) {
  console.error(stopped);
  process.exitCode = 1;
}
