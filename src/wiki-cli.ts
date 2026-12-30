#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { readApiKey } from "./files.ts";
import { matchingGlossary } from "./key.ts";
import { openaiProvider } from "./openai.ts";
import { parseWiki, WIKI_LIMIT, WikiError } from "./wiki.ts";
import { blocks, candidates } from "./wiki-candidates.ts";
import { compare, InputError, preview, snapshot, uses } from "./wiki-preview.ts";

const help = {
  candidates: `torres-wiki candidates [--wiki wiki.md] [--limit n] <files...>
Rank terms in at least two blocks by files, then blocks (default limit 128).`,
  uses: `torres-wiki uses --db file [--library l] [--owner o] --target lang <term> <files...>
Show matching blocks and stored translations. Use SDK paths and a closed database.`,
  check: `torres-wiki check --target lang --wiki wiki.md [files...]
Check syntax, conflicts, size, overflow and unused terms. Warnings exit 0, errors 1.`,
  preview: `torres-wiki preview --target lang --before old.md --after new.md [--db file] [--library l] [--owner o] [--input-usd n --output-usd n] [--key-file file --max-usd n] <files...>
Estimate retranslation offline. Supply both prices per million tokens for USD.
With both prices, key and budget, compare one block twice using OpenAI gpt-6-luna.`,
};
type Command = keyof typeof help;
const flags: Record<Command, string[]> = {
  candidates: ["wiki", "limit"],
  uses: ["db", "library", "owner", "target"],
  check: ["target", "wiki"],
  preview: [
    "before",
    "after",
    "db",
    "library",
    "owner",
    "target",
    "input-usd",
    "output-usd",
    "key-file",
    "max-usd",
  ],
};
function read(path: string, kind: string) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    throw new InputError("Cannot read " + kind);
  }
}
function parse(args: string[], command: Command) {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        ...Object.fromEntries(flags[command].map((name) => [name, { type: "string" }])),
        json: { type: "boolean" },
      },
    });
    return { options: values as Record<string, string | undefined>, positionals };
  } catch {
    throw new InputError("Invalid option or missing value. See torres-wiki " + command + " --help");
  }
}

export async function main(args: string[], provider = openaiProvider) {
  const json = args.includes("--json");
  const result = (data: unknown, plain: string) => ({
    code: 0,
    text: json ? JSON.stringify(data) : plain,
  });
  try {
    const command = args[0] as Command;
    if (args.includes("--help")) {
      const usage =
        (Object.hasOwn(help, command) ? help[command] : Object.values(help).join("\n\n")) +
        "\nOptions: --json, --help";
      return result({ help: usage }, usage);
    }
    if (!Object.hasOwn(help, command))
      throw new InputError("Expected candidates, uses, check or preview. See torres-wiki --help");
    const { options: o, positionals } = parse(args.slice(1), command);
    function required(name: string) {
      const value = o[name];
      if (!value?.trim()) throw new InputError("Expected --" + name);
      return value;
    }
    function positive(name: string) {
      const n = Number(required(name));
      if (!Number.isFinite(n) || n <= 0) throw new InputError("Expected positive --" + name);
      return n;
    }
    const target = command === "candidates" ? undefined : required("target");
    if (o.owner !== undefined) required("owner");
    if (o.library !== undefined) required("library");
    const term = command === "uses" ? positionals.shift() : undefined;
    if (command === "uses" && !term?.trim()) throw new InputError("Expected a term");
    if (command !== "check" && !positionals.length) throw new InputError("Expected Markdown files");
    const documents = new Map(
      [...new Set(positionals)].map((file) => [file, read(file, "Markdown file")]),
    );
    const input = [...documents].flatMap(([file, text]) => blocks(file, text));
    const wiki = (name: string) => parseWiki(read(required(name), name + " wiki"), target);
    if (command === "candidates") {
      const limit = o.limit === undefined ? 128 : positive("limit");
      if (!Number.isSafeInteger(limit)) throw new InputError("Expected integer --limit");
      const rows = candidates(input, o.wiki === undefined ? undefined : wiki("wiki"), limit);
      return result(
        rows,
        rows
          .map((r) =>
            [
              `${r.term} — ${r.files} files, ${r.blocks} blocks, ${r.occurrences} occurrences${r.mostlyInPhrases ? " (mostly in phrases)" : ""}`,
              ...r.places.map((p) => `  ${p.file}:${p.line}  ${p.excerpt}`),
            ].join("\n"),
          )
          .join("\n") || "No candidates",
      );
    }
    if (command === "check") {
      const { terms, tokens, overflow } = wiki("wiki");
      const seen = new Set(input.flatMap((b) => matchingGlossary(b.unit.source, terms)));
      const unused = positionals.length ? terms.filter((e) => !seen.has(e)).map((e) => e.term) : [];
      const extra = overflow.map((e) => e.term);
      return result(
        { tokens, limit: WIKI_LIMIT, overflow: extra, unused },
        [
          `${tokens}/${WIKI_LIMIT} estimated tokens`,
          ...extra.map((t) => "Warning: overflow — " + t),
          ...unused.map((t) => "Warning: unused — " + t),
        ].join("\n"),
      );
    }
    const scope = { target: target!, owner: o.owner ?? "default", library: o.library ?? null };
    if (command === "uses") {
      const rows = snapshot(required("db"), (db) => uses(db!, scope, term!, input));
      return result(
        rows,
        rows
          .map((r) => `${r.file}:${r.line}  ${r.source}\n  → ${r.translation ?? "(missing)"}`)
          .join("\n") || "No uses",
      );
    }
    const paid = o["key-file"] !== undefined || o["max-usd"] !== undefined;
    const max = paid ? positive("max-usd") : 0;
    const keyFile = paid ? required("key-file") : undefined;
    const priced = paid || o["input-usd"] !== undefined || o["output-usd"] !== undefined;
    const rate = priced ? positive("input-usd") : 0;
    const price = priced
      ? { input: rate, cachedInput: rate, cacheWrite: rate, output: positive("output-usd") }
      : undefined;
    const before = read(required("before"), "before wiki"),
      after = read(required("after"), "after wiki");
    const old = parseWiki(before, target),
      next = parseWiki(after, target);
    const { report: r, sample } = snapshot(o.db === undefined ? undefined : required("db"), (db) =>
      preview(db, scope, old, next, input, price),
    );
    let comparison;
    if (keyFile && sample) {
      let apiKey;
      try {
        apiKey = readApiKey(keyFile);
      } catch {
        throw new InputError("Expected one key in a private regular file (chmod 600)");
      }
      comparison = await compare(
        provider({ apiKey }),
        price!,
        max,
        target!,
        sample,
        documents.get(sample.file)!,
        [before, after],
      );
    }
    return result(
      { ...r, comparison },
      [
        `${r.changed} changed blocks, ${r.blocks} to translate again (${r.unique} unique), ${r.uncachedBefore} missing before`,
        `Estimated tokens: ${r.inputTokens} input, ${r.outputTokens} output. Cost: ${r.usd === null ? "unknown (supply --input-usd and --output-usd)" : "USD " + r.usd}`,
        ...(comparison
          ? [
              `${comparison.file}:${comparison.line}  ${comparison.source}`,
              "Before: " + comparison.before,
              "After: " + comparison.after,
            ]
          : []),
      ].join("\n"),
    );
  } catch (e) {
    const error =
      e instanceof InputError || e instanceof WikiError
        ? e.message
        : "Unable to process wiki command";
    return { code: 1, text: json ? JSON.stringify({ error }) : error };
  }
}
if (import.meta.main) {
  const { code, text } = await main(process.argv.slice(2));
  (code ? console.error : console.log)(text);
  process.exitCode = code;
}
