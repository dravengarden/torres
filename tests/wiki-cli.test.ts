import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createTorres } from "../src/sdk.ts";
import { main } from "../src/wiki-cli.ts";
import { fakeProvider } from "./fake.ts";

const target = ["--target", "zh-CN"];
const header = "---\ntorres-wiki: 1\ntarget: zh-CN\n---\n";
const table = header + "## Terms\n| Source | Translation | Note |\n|---|---|---|\n";
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "wiki-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name: string, text: string) => {
    const path = join(dir, name);
    writeFileSync(path, text, { mode: 0o600 });
    return path;
  };
  const before = write("before.md", header),
    after = write("after.md", table + "|branch|树枝||\n");
  const source = "Trim the branch.\n\nPrune the branch.\n\nWater the tree.";
  const file = write("guide.md", source);
  const preview = ["preview", ...target, "--before", before, "--after", after, file];
  return { dir, write, file, source, before, after, preview, db: join(dir, "cache.db") };
}

async function json(args: string[], code = 0) {
  const result = await main([...args, "--json"]);
  assert.equal(result.code, code, result.text);
  return JSON.parse(result.text);
}

test("candidates count across files, fold plurals and prefer independent examples", async (t) => {
  const { write } = fixture(t);
  const a = write(
    "a.md",
    "Cache policies. `hidden` MUST [go](https://hidden.test)\n\nCache policies.\n\nCache policy.\n\nOther\npolicies.\n\nTree.\n\nTree.\n\nTree.",
  );
  const b = write(
    "b.md",
    "Cache policies. `hidden` MUST [go](https://hidden.test)\n\nCache.\n\n```\nhidden\n```",
  );
  const args = ["candidates", a, b];
  const rows = await json(args);
  assert.equal(rows[0].files, 2);
  const cache = rows.find((r: { term: string }) => r.term === "Cache");
  assert.equal(cache.blocks, 5);
  assert.equal(cache.mostlyInPhrases, true);
  assert.equal(cache.places.length, 3);
  assert.deepEqual(cache.places[0], { file: b, line: 3, excerpt: "Cache.", alone: true });
  assert.equal(rows.find((r: { term: string }) => r.term === "Cache policies").blocks, 4);
  assert.equal(rows.find((r: { term: string }) => r.term === "policies").places[0].line, 8);
  assert.doesNotMatch(JSON.stringify(rows.map((r: { term: string }) => r.term)), /hidden|MUST/);
  const wiki = write("terms.md", table + "|policy|策略||\n");
  const known = await json([...args, "--wiki", wiki]);
  assert.ok(!known.some((r: { term: string }) => r.term === "policies"));
  assert.equal((await json([...args, "--limit", "1"])).length, 1);
  assert.match((await main(args)).text, /mostly in phrases/);
  assert.match((await json([...args, "--limit", "0"], 1)).error, /limit/);
});

test("check reports warnings, rejects invalid rows and conflicts without quoting them", async (t) => {
  const { write, file } = fixture(t);
  const check = (wiki: string) => ["check", ...target, "--wiki", wiki, file];
  const validated = await json(["check", ...target, "--wiki", "skills/torres-wiki/example.md"]);
  assert.deepEqual(validated.overflow, []);
  const example = await json(check("skills/torres-wiki/example.md"));
  assert.deepEqual(example.unused, ["GroveKit"]);
  const large = write("big.md", table + "|zebra|keep|" + "x".repeat(16000) + "|\n");
  const result = await json(check(large));
  assert.ok(result.tokens > result.limit);
  assert.deepEqual(result.overflow, ["zebra"]);
  for (const [text, message] of [
    [table + "|private|", "line 8"],
    [table + "|private|keep||\n|Private|冲突||", "line 9"],
    [header + "## Style\n" + "x".repeat(16000), "4000"],
  ] as const) {
    const { error } = await json(check(write("bad.md", text)), 1);
    assert.ok(error.includes(message));
    assert.doesNotMatch(error, /private/i);
  }
});

test("uses, check and offline preview make no requests and leave a closed SQLite store untouched", async (t) => {
  const { dir, db, source, file, preview, after } = fixture(t);
  const fake = fakeProvider();
  const app = createTorres({
    storage: db,
    provider: fake.provider,
    model: "fake",
    effort: "none",
    price: { input: 1, output: 2, cachedInput: 1, cacheWrite: 1 },
    limits: { dailyUsd: 1, monthlyUsd: 1 },
    concurrency: 1,
  });
  const stream = app.openStream({ target: "zh-CN", library: "manual", owner: "editor" });
  await stream.translate({ path: file, source, lineage: "main", revision: 1 }).result();
  const updated = app.openStream({
    target: "zh-CN",
    library: "manual",
    owner: "editor",
    wiki: readFileSync(after, "utf8"),
  });
  await updated
    .translate({ path: "excerpt.md", source: "Trim the branch.", lineage: "main", revision: 1 })
    .result();
  await app.close();
  const snapshot = () =>
    [dir, ...readdirSync(dir).map((f) => join(dir, f))].map((path) => [
      path,
      statSync(path, { bigint: true }).mtimeNs,
      path === dir ? null : readFileSync(path),
    ]);
  const initial = snapshot();
  const fetch = t.mock.method(globalThis, "fetch", () => {
    throw new Error("offline");
  });
  const scope = ["--db", db, "--owner", "editor", "--library", "manual"];
  const args = ["uses", ...scope, ...target, "branch", file];
  const rows = await json(args);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].translation, "译：Prune the branch.");
  assert.equal((await json(args.map((a) => (a === "manual" ? "other" : a))))[0].translation, null);
  assert.match((await main(args)).text, /→ 译/);
  await json(["check", ...target, "--wiki", after, file]);
  const report = await json([...preview, ...scope]);
  assert.equal(report.changed, 2);
  assert.equal(report.blocks, 1);
  assert.equal(report.usd, null);
  assert.equal((await json([...preview, "--db", db])).blocks, 0);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(snapshot(), initial);
});

test("missing databases and invalid CLI arguments exit 1 without creating storage", async (t) => {
  const { dir, db, file, preview } = fixture(t);
  const files = readdirSync(dir);
  for (const args of [["uses", ...target, "branch", file], preview]) {
    const result = spawnSync(process.execPath, ["src/wiki-cli.ts", ...args, "--db", db, "--json"], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(JSON.parse(result.stderr).error, /database/);
  }
  assert.deepEqual(readdirSync(dir), files);
  for (const command of ["candidates", "uses", "check", "preview"]) {
    assert.match((await main([command, "--help"])).text, new RegExp("torres-wiki " + command));
    assert.doesNotMatch((await json([command, "--private-value"], 1)).error, /private-value/);
  }
});

test("preview follows matching keys, requires explicit prices and shares the sample budget", async (t) => {
  const { preview, write, after, file } = fixture(t);
  const rates = ["--input-usd", "1", "--output-usd", "2"];
  const report = await json([...preview, ...rates]);
  assert.equal(report.blocks, 2);
  assert.equal(report.usd, (report.inputTokens + 2 * report.outputTokens) / 1e6);
  const style = write("style.md", table + "|branch|树枝|note|\n## Style\nBrief.");
  const args = ["preview", ...target, "--before", after, "--after", style, file];
  assert.equal((await json(args)).changed, 0);
  const key = ["--key-file", write("key", "fake-secret")];
  const max = ["--max-usd", "1"];
  const fake = fakeProvider();
  for (const flags of [key, max, [...key, ...max], [...rates, ...key, "--max-usd", "0.000001"]]) {
    const error = await main([...args, ...flags], () => fake.provider);
    assert.equal(error.code, 1);
    assert.doesNotMatch(error.text, /fake-secret|Trim/);
  }
  assert.equal(fake.requests.length, 0);
  const capped = fakeProvider();
  const limited = await main(
    [...args, ...rates, ...key, "--max-usd", "0.0011"],
    () => capped.provider,
  );
  assert.equal(limited.code, 1);
  assert.equal(capped.requests.length, 1);
  const result = await main([...args, ...rates, ...key, ...max, "--json"], () => fake.provider);
  assert.equal(result.code, 0, result.text);
  const { comparison } = JSON.parse(result.text);
  assert.equal(comparison.before, "译：Trim the branch.");
  assert.equal(comparison.after, comparison.before);
  assert.equal(fake.requests.length, 2);
  assert.notEqual(fake.requests[0]!.instructions, fake.requests[1]!.instructions);
  assert.doesNotMatch(fake.requests[0]!.input, /Water/);
});
