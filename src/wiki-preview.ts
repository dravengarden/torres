import { realpathSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { translationKey } from "./key.ts";
import { MemoryStore } from "./memory.ts";
import { instructions, requestInput } from "./prompt.ts";
import type { Provider, Price } from "./provider.ts";
import { createTorres } from "./sdk.ts";
import { estimateTokens } from "./segment.ts";
import type { Block } from "./wiki-candidates.ts";
import { type Wiki, wikiOverflow } from "./wiki.ts";

export class InputError extends Error {}

// Even a read-only WAL connection can create sidecars. Require a quiet snapshot.
export function snapshot<T>(file: string | undefined, read: (db?: DatabaseSync) => T): T {
  if (!file) return read();
  let db: DatabaseSync | undefined;
  try {
    const path = realpathSync(file);
    if (!statSync(path).isFile()) throw new InputError("Expected a database file");
    for (const suffix of ["-wal", "-journal"])
      if (statSync(path + suffix, { throwIfNoEntry: false })?.size)
        throw new InputError("Close the database or supply a checkpointed snapshot");
    db = new DatabaseSync(pathToFileURL(path).href + "?immutable=1", { readOnly: true });
    return read(db);
  } catch (e) {
    if (e instanceof InputError) throw e;
    throw new InputError("Cannot read Torres database. Check that it exists and is valid");
  } finally {
    db?.close();
  }
}

interface Scope {
  owner: string;
  target: string;
  library: string | null;
}
export function uses(
  db: DatabaseSync,
  { owner, target, library }: Scope,
  term: string,
  input: Block[],
) {
  const query = db.prepare(`SELECT t.translation FROM documents d
    JOIN versions v ON v.document_id=d.id JOIN version_units u ON u.version_id=v.id
    JOIN translations t ON t.key=u.key AND t.owner=d.owner
    WHERE d.owner=? AND d.target_lang=? AND (? IS NULL OR d.library=?)
      AND d.path=? AND u.source=? AND u.kind=?
    ORDER BY (u.position=?) DESC,v.seen_at DESC,v.id DESC LIMIT 1`);
  return input
    .filter(({ unit }) => unit.source.toLowerCase().includes(term.toLowerCase()))
    .map(({ file, line, unit }) => ({
      file,
      line,
      source: unit.source,
      translation:
        query.get(owner, target, library, library, file, unit.source, unit.kind, unit.index)
          ?.translation ?? null,
    }));
}

export function preview(
  db: DatabaseSync | undefined,
  { owner, target, library }: Scope,
  before: Wiki,
  after: Wiki,
  input: Block[],
  price?: Price,
) {
  const cached = db?.prepare("SELECT 1 FROM translations WHERE owner=? AND key=?");
  const prior =
    library &&
    db?.prepare(`SELECT 1 FROM version_units u JOIN versions v ON v.id=u.version_id
    JOIN documents d ON d.id=v.document_id WHERE d.owner=? AND d.library=? AND d.target_lang=? AND u.key=? LIMIT 1`);
  const keys = new Set<string>();
  let changed = 0,
    blocks = 0,
    inputTokens = 0,
    outputTokens = 0,
    uncachedBefore = 0;
  let sample: Block | undefined;
  const prefix = instructions({ targetLang: target, notes: "", glossary: [], wiki: after });
  for (const block of input) {
    const { unit } = block;
    const key = (wiki: Wiki) =>
      translationKey({ unit, owner, targetLang: target, glossary: wiki.terms, styleRevision: 1 });
    const old = key(before),
      next = key(after);
    if (old === next) continue;
    changed++;
    sample ??= block;
    if (cached?.get(owner, next)) continue;
    if (cached && (!cached.get(owner, old) || (prior && !prior.get(owner, library, target, old)))) {
      uncachedBefore++;
      continue;
    }
    blocks++;
    if (keys.has(next)) continue;
    keys.add(next);
    // Estimate isolated cold requests with a six-character marker and equal-length output.
    inputTokens +=
      estimateTokens(prefix) +
      estimateTokens(wikiOverflow(after, [unit]) + requestInput("000000", [unit]));
    outputTokens += estimateTokens(`<<000000 1>>\n${unit.source}\n<<000000 end>>`);
  }
  const usd = price ? (inputTokens * price.input + outputTokens * price.output) / 1e6 : null;
  return {
    sample: sample ?? input[0],
    report: { changed, blocks, uncachedBefore, unique: keys.size, inputTokens, outputTokens, usd },
  };
}

export async function compare(
  provider: Provider,
  price: Price,
  max: number,
  target: string,
  block: Block,
  source: string,
  wikis: string[],
) {
  // Freeze the budget window across both jobs, even at midnight.
  const now = Date.now(),
    storage = new MemoryStore(() => now);
  const app = createTorres({
    provider,
    storage,
    price,
    model: "gpt-6-luna",
    effort: "none",
    concurrency: 1,
    limits: { dailyUsd: max, monthlyUsd: max },
  });
  try {
    const texts: string[] = [];
    for (const [i, wiki] of wikis.entries()) {
      // Separate owners prevent reuse even for style-only changes.
      const stream = app.openStream({
        target,
        library: "sample",
        owner: String(i),
        wiki,
        promptCache: "off",
      });
      const job = stream.translate({
        source,
        path: block.file,
        lineage: "sample",
        revision: 1,
        mode: "lazy",
      });
      job.focus({ visible: [block.unit.index] });
      try {
        for await (const event of job) {
          if (event.type === "degraded" && event.reason)
            throw new InputError("Sample stopped: " + event.reason);
          const unit =
            event.type === "unit"
              ? event.unit
              : event.type === "snapshot"
                ? event.units[block.unit.index]
                : undefined;
          if (unit?.status === "verified") {
            texts.push(unit.translation!);
            break;
          }
          if (event.type === "idle") break;
        }
      } finally {
        job.cancel();
      }
      if (texts.length !== i + 1) throw new InputError("Sample failed or could not be verified");
    }
    return {
      file: block.file,
      line: block.line,
      source: block.unit.source,
      before: texts[0],
      after: texts[1],
    };
  } finally {
    await app.close();
    await storage.close();
  }
}
