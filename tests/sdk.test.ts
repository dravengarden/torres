import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createTorres, TorresError, type TorresOptions, type JobEvent } from "torres";
import { MemoryStore } from "torres/memory";
import type { Storage } from "torres/storage";
import { storageConformance } from "torres/storage-conformance";
import { ProviderError, type Provider } from "torres/provider";
import { main } from "../examples/translate.ts";
import { fakeProvider, sentTo } from "./fake.ts";

const config = (
  provider: Provider,
  storage: Storage | string = new MemoryStore(),
): TorresOptions => ({
  provider,
  storage,
  model: "fake",
  effort: "none",
  concurrency: 2,
  price: { input: 1, cachedInput: 0.1, cacheWrite: 1, output: 5 },
  limits: { dailyUsd: 1, monthlyUsd: 5 },
});
const streamOptions = { library: "books", target: "zh-CN" };
const file = { path: "a.md", lineage: "main", revision: 1, source: "A short example." };
const many = {
  ...file,
  source: Array.from({ length: 8 }, (_, i) => "Number " + i + ".").join("\n\n"),
};
function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "torres-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function collect(job: AsyncIterable<JobEvent>) {
  const events: JobEvent[] = [];
  for await (const event of job) events.push(event);
  return events;
}
const typed = (code: string) => (e: unknown) => e instanceof TorresError && e.code === code;

test("package exports and strict inputs reject unsupported features before spending", async () => {
  const fake = fakeProvider(),
    cfg = config(fake.provider);
  assert.equal(typeof storageConformance, "function");
  for (const bad of [
    { price: undefined },
    { limits: undefined },
    { concurrency: 0 },
    { promptCache: "12h" },
  ])
    assert.throws(() => createTorres({ ...cfg, ...bad } as TorresOptions), typed("input"));
  const app = createTorres(cfg);
  for (const option of ["wiki", "pins", "promptCache"])
    assert.throws(() => app.openStream({ ...streamOptions, [option]: true }), new RegExp(option));
  const stream = app.openStream(streamOptions);
  for (const bad of [{ format: "text" }, { pin: true }, { revision: -1 }, { wiki: "x" }])
    assert.throws(() => stream.translate({ ...file, ...bad } as typeof file), typed("input"));
  assert.equal(fake.requests.length, 0);
  await app.close();
});

test("default key and prompt are fixed, snapshot precedes ordered events and focus controls the first batch", async () => {
  const fake = fakeProvider(),
    app = createTorres(config(fake.provider)),
    stream = app.openStream(streamOptions);
  const job = stream.translate(file);
  const events = await collect(job);
  const first = events[0]!;
  assert.ok(first.type === "snapshot");
  assert.equal(
    first.plan[0]!.key,
    "582d23562626d06641055652d6946ff9d79e60bab422aa4bcd3b88e962d262a9",
  );
  assert.equal(
    createHash("sha256").update(fake.requests[0]!.instructions).digest("hex"),
    "0cfa7ff70b106ce02ac25e836eeb73b55a7feb0278d650aa73de9604a996599a",
  );
  assert.ok(events.every((e, i) => e.revision === first.revision + i));
  assert.equal(events.at(-1)!.type, "idle");
  assert.equal((await job.result()).text, "译：" + file.source);
  const lazy = stream.translate({ ...many, mode: "lazy" });
  lazy.focus({ visible: [6], nearby: [7] });
  await tick();
  assert.deepEqual(sentTo(fake.requests).slice(1), [["Number 6.", "Number 7."]]);
  assert.ok((await lazy.result()).complete);
  await app.close();
});

test("lookup never dispatches, edits send one block, SQLite reopens and opaque bytes survive", async (t) => {
  const db = join(temp(t), "example.db");
  const fake = fakeProvider(),
    app = createTorres(config(fake.provider, db)),
    stream = app.openStream(streamOptions);
  const a = { ...file, source: "First paragraph.\n\nSecond paragraph." };
  const b = { ...a, revision: 2, source: a.source.replace("Second", "Changed") };
  assert.equal((await stream.lookup(a)).kept.length, 2);
  const opaque = { ...file, source: "\uFEFF---\r\nx: 2\r\n---\r\n\r\n```\r\n123\r\n```\r\n" };
  assert.equal((await stream.translate(opaque).result()).text, opaque.source);
  assert.equal(fake.requests.length, 0);
  await stream.translate(a).result();
  const result = await stream.translate(b).result();
  assert.ok(result.complete);
  assert.deepEqual(sentTo(fake.requests), [
    ["First paragraph.", "Second paragraph."],
    ["Changed paragraph."],
  ]);
  await app.close();
  const next = createTorres(config(fake.provider, db)),
    reader = next.openStream(streamOptions);
  assert.deepEqual(await reader.lookup(b), result);
  assert.deepEqual(await reader.translate(b).result(), result);
  assert.equal(fake.requests.length, 2);
  await next.close();
});

test("streams share paid work, cancelling one reader and leaving a loop preserve another", async () => {
  const fake = fakeProvider({ hold: true }),
    store = new MemoryStore(),
    app = createTorres(config(fake.provider, store));
  const a = app.openStream(streamOptions).translate(file);
  const b = app.openStream({ ...streamOptions, library: "other" }).translate(file);
  for await (const event of b) {
    assert.equal(event.type, "snapshot");
    break;
  }
  await tick();
  assert.equal(fake.requests.length, 1);
  a.cancel();
  await assert.rejects(a.result(), typed("cancelled"));
  fake.release();
  assert.ok((await b.result()).complete);
  assert.equal((await app.usage()).readers, 0);
  await app.close();
  assert.ok((await store.spent("fake")).dayUsd > 0);
  await store.close();
});

test("cancel, close and erase reject running jobs; only erase discards paid results", async () => {
  for (const op of ["cancelled", "closed", "erased"]) {
    const fake = fakeProvider({ hold: true }),
      store = new MemoryStore(),
      app = createTorres(config(fake.provider, store));
    const stream = app.openStream(streamOptions);
    const job = stream.translate({ ...many, mode: "prefetch" });
    await tick();
    assert.equal(fake.requests.length, 1);
    const pending = job.result();
    let closing: Promise<void> | undefined;
    if (op === "cancelled") job.cancel();
    else if (op === "closed") closing = app.close();
    else await app.erase(streamOptions.library);
    await assert.rejects(pending, typed(op));
    fake.release();
    await (closing ?? app.close());
    assert.equal(fake.requests.length, 1);
    const fresh = createTorres(config(fake.provider, store));
    const hits = await fresh.openStream(streamOptions).lookup(many);
    assert.equal(hits.kept.length === 8, op === "erased");
    await fresh.close();
  }
});

test("a slow iterator gets a replacement snapshot and a late reader sees the final state", async () => {
  const provider: Provider = {
    id: "fake",
    enforcesOutputCap: true,
    async *stream(req) {
      const code = /<<(\w+) 1>>/.exec(req.input)![1];
      yield { type: "delta", text: `<<${code} 1>>\n` };
      for (let i = 0; i < 160; i++) yield { type: "delta", text: "词" };
      yield { type: "delta", text: `<<${code} end>>` };
      yield { type: "done", usage: null, truncated: false };
    },
  };
  const app = createTorres(config(provider)),
    job = app.openStream(streamOptions).translate(file);
  const reader = job[Symbol.asyncIterator]();
  assert.equal((await reader.next()).value.type, "snapshot");
  assert.ok((await job.result()).complete);
  const rest: JobEvent[] = [];
  for (let item = await reader.next(); !item.done; item = await reader.next())
    rest.push(item.value);
  assert.ok(rest.length <= 64);
  assert.ok(rest[0]?.type === "snapshot" && rest[0].units[0]!.draft!.length >= 64);
  assert.equal((await collect(job)).length, 1);
  await app.close();
});

test("custom wording preserves the protocol and checks, separates plans, flights and rejections, and honors explicit revisions", async () => {
  const fake = fakeProvider({ edit: (s) => s.replace("42", "43") }),
    app = createTorres(config(fake.provider));
  const custom = (system: string, revision?: string) =>
    app.openStream({
      ...streamOptions,
      prompts: { system, translation: "Keep the meaning.", ...(revision ? { revision } : {}) },
    });
  const one = custom("Role A"),
    two = custom("Role B");
  const [a, b] = await Promise.all([one.translate(file).result(), two.translate(file).result()]);
  assert.ok(a.complete && b.complete);
  assert.equal(fake.requests.length, 2);
  const prefix = fake.requests[0]!.instructions;
  assert.match(prefix, /^Role A\n/);
  assert.match(prefix, /Input format[\s\S]*Output format[\s\S]*<<code end>>/);
  assert.match(prefix, /Rules\nKeep the meaning\.$/);
  assert.notEqual(prefix, fake.requests[1]!.instructions);
  const bad = { ...file, source: "Count 42." };
  for (const stream of [one, two]) {
    const result = await stream.translate(bad).result();
    assert.equal(result.text, bad.source);
    assert.equal(result.complete, false);
    assert.match(result.kept[0]!.reason, /numbers/);
  }
  assert.equal(fake.requests.length, 6);
  assert.ok(fake.requests.slice(2, 4).every((r) => r.instructions === prefix));
  await custom("Role A", "v1").translate(file).result();
  await custom("Role B", "v1").translate(file).result();
  assert.equal(fake.requests.length, 7);
  await app.close();
});

test("quota and authentication return partial results and allow an explicit retry", async () => {
  for (const code of ["quota", "authentication"] as const) {
    const fake = fakeProvider(),
      app = createTorres(config(fake.provider));
    fake.failures.push(new ProviderError(code, "refused", false));
    const job = app.openStream(streamOptions).translate(file);
    const partial = await job.result();
    assert.equal(partial.reason, code);
    assert.equal(partial.text, file.source);
    assert.equal(partial.complete, false);
    job.retranslate([0]);
    assert.ok((await job.result()).complete);
    await app.close();
  }
});

test("streams share concurrency and a budget can pause a partially translated file", async () => {
  const fake = fakeProvider({ hold: true }),
    cfg = config(fake.provider);
  cfg.concurrency = 1;
  cfg.limits.dailyUsd = 0.0025;
  const app = createTorres(cfg);
  const job = app.openStream(streamOptions).translate(many);
  const other = app.openStream({ ...streamOptions, library: "other" }).translate(file);
  await tick();
  assert.equal(fake.requests.length, 1);
  fake.release();
  await tick();
  assert.equal(fake.requests.length, 1);
  const partial = await job.result();
  assert.equal(partial.reason, "budget");
  assert.equal(partial.kept.length, 5);
  assert.equal((await other.result()).reason, "budget");
  await app.close();
});

test("storage errors are typed and unobserved jobs never leak rejections", async () => {
  const store = new MemoryStore(),
    fake = fakeProvider(),
    app = createTorres(config(fake.provider, store));
  const stream = app.openStream(streamOptions);
  stream.translate(file).cancel();
  store.saveTranslation = async () => {
    throw new Error("offline");
  };
  await assert.rejects(stream.translate(file).result(), typed("storage"));
  store.translations = async () => {
    throw new Error("offline");
  };
  stream.translate(many);
  await assert.rejects(stream.lookup(file), typed("storage"));
  await tick();
  await app.close();
});

test("the example reads a private key, uses SQLite and writes a separate output file", async (t) => {
  const dir = temp(t),
    key = join(dir, "key"),
    path = join(dir, "a.md"),
    db = join(dir, "example.db");
  writeFileSync(key, "test-key\n", { mode: 0o600 });
  writeFileSync(path, file.source);
  const fake = fakeProvider();
  await main([key, db, path], (options) => {
    assert.equal(options.apiKey, "test-key");
    return fake.provider;
  });
  assert.equal(readFileSync(path + ".zh.md", "utf8"), "译：" + file.source);
  assert.equal(fake.requests.length, 1);
});

test("the first end marker wins and a normal usage report still settles", async () => {
  for (const tail of ["", " ".repeat(256), "repeat"]) {
    let signal: AbortSignal | undefined;
    const provider: Provider = {
      id: "fake",
      enforcesOutputCap: true,
      async *stream(req) {
        signal = req.signal;
        const code = /<<(\w+) 1>>/.exec(req.input)![1],
          end = `<<${code} end>>`;
        yield { type: "delta", text: `<<${code} 1>>\n译：${file.source}\n${end.slice(0, -1)}` };
        yield { type: "delta", text: ">" + (tail === "repeat" ? end : tail) };
        if (tail === "repeat") yield { type: "delta", text: `<<${code} 1>>\nignored\n${end}` };
        yield {
          type: "done",
          truncated: false,
          usage: { input: 10, cachedInput: 0, cacheWrite: 0, output: 10, reasoning: 0 },
        };
      },
    };
    const app = createTorres(config(provider));
    const result = await app.openStream(streamOptions).translate(file).result();
    assert.equal(result.text, "译：" + file.source);
    assert.equal(signal?.aborted, false);
    const usage = await app.usage();
    assert.equal(usage.recent[0]!.state, "settled");
    assert.equal(usage.spent.dayUsd, 60 / 1e6);
    await app.close();
  }
});

test(
  "runaway blanks, repeated markers and silence abort after the marker without losing verified work",
  { timeout: 10000 },
  async () => {
    for (const tail of ["blanks", "repeated", "silent"]) {
      const protectedFile = { ...many, source: "Wait 5 seconds." };
      const store = new MemoryStore();
      let reserved = 0,
        aborted = false;
      const provider: Provider = {
        id: "fake",
        enforcesOutputCap: true,
        async *stream(req) {
          reserved = (await store.spent("fake")).dayUsd;
          const code = /<<(\w+) 1>>/.exec(req.input)![1],
            end = `<<${code} end>>`;
          try {
            yield {
              type: "delta",
              text:
                `<<${code} 1>>\n译：${protectedFile.source}\n${end}` +
                (tail === "blanks" ? " ".repeat(257) : ""),
            };
            if (tail === "silent") {
              await new Promise<void>((resolve) =>
                req.signal!.addEventListener("abort", () => resolve(), { once: true }),
              );
              throw new ProviderError("interrupted", "aborted", true);
            } else
              for (let i = 0; i < 40; i++)
                yield { type: "delta", text: tail === "blanks" ? " " : end };
          } finally {
            aborted = req.signal!.aborted;
          }
        },
      };
      const app = createTorres(config(provider, store));
      const start = performance.now();
      const stream = app.openStream(streamOptions);
      const result = await stream.translate(protectedFile).result();
      await tick();
      assert.ok(aborted);
      if (tail === "silent") assert.ok(performance.now() - start >= 4900);
      assert.ok(result.complete);
      assert.deepEqual(await stream.lookup(protectedFile), result);
      const usage = await app.usage();
      assert.equal(usage.recent.length, 1);
      assert.equal(usage.recent[0]!.state, "lost");
      assert.equal(usage.stopped, null);
      assert.equal(usage.spent.dayUsd, reserved);
      assert.ok(reserved > 0);
      await app.close();
    }
  },
);

test("a provider failure keeps source while a ledger failure rejects with a typed error", async () => {
  const fake = fakeProvider(),
    store = new MemoryStore(),
    app = createTorres(config(fake.provider, store));
  const stream = app.openStream(streamOptions);
  fake.failures.push(...[1, 2].map(() => new ProviderError("rejected", "storage error", false, 1)));
  const job = stream.translate(file);
  const result = await job.result();
  assert.equal(result.text, file.source);
  assert.equal(result.kept[0]!.reason, "storage error");
  store.settleAttempt = async () => {
    throw new Error("write failed");
  };
  job.retranslate();
  await assert.rejects(job.result(), typed("storage"));
  assert.equal((await app.usage()).recent[0]!.state, "lost");
  await app.close();
});

test("cancel during reservation leaves no charge or provider call, even with a lazy reader", async () => {
  const store = new MemoryStore(),
    fake = fakeProvider(),
    app = createTorres(config(fake.provider, store));
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const reserve = store.startAttempt.bind(store);
  store.startAttempt = async (...args) => {
    const id = await reserve(...args);
    started.resolve();
    await release.promise;
    return id;
  };
  const stream = app.openStream(streamOptions);
  const job = stream.translate(file);
  await started.promise;
  const lazy = stream.translate({ ...file, mode: "lazy" });
  await tick();
  job.cancel();
  release.resolve();
  await tick();
  assert.equal((await app.usage()).spent.dayUsd, 0);
  assert.equal(fake.requests.length, 0);
  assert.ok((await lazy.result()).complete);
  await app.close();
});

test("equal streams join one plan, named owners have independent storage and erasure", async () => {
  const fake = fakeProvider({ hold: true }),
    app = createTorres(config(fake.provider));
  const first = app.openStream(streamOptions),
    second = app.openStream(streamOptions);
  const named = app.openStream({ ...streamOptions, owner: "reader" });
  const jobs = [first.translate(file), second.translate(file)];
  await tick();
  assert.equal(fake.requests.length, 1);
  assert.equal((await app.usage()).documents, 1);
  fake.release();
  for (const job of jobs) assert.ok((await job.result()).complete);
  assert.equal((await named.lookup(file)).complete, false);
  const next = named.translate(file);
  await tick();
  fake.release();
  await next.result();
  assert.equal(fake.requests.length, 2);
  assert.ok(await app.erase(streamOptions.library, "reader"));
  assert.equal((await named.lookup(file)).complete, false);
  assert.ok((await first.lookup(file)).complete);
  await app.close();
});

test("different wording with one storage revision isolates concurrent flights and failed checks", async () => {
  const fake = fakeProvider({ hold: true, edit: () => "`extra`" }),
    app = createTorres(config(fake.provider));
  const open = (system: string) =>
    app.openStream({ ...streamOptions, prompts: { system, revision: 1 } });
  const a = open("First role"),
    b = open("Second role");
  const jobs = [a.translate(file), b.translate(file)];
  await tick();
  assert.equal(fake.requests.length, 2);
  assert.notEqual(fake.requests[0]!.instructions, fake.requests[1]!.instructions);
  for (let i = 0; i < 2; i++) {
    fake.release();
    fake.release();
    await tick();
  }
  for (const job of jobs) assert.equal((await job.result()).complete, false);
  assert.equal(fake.requests.length, 4);
  const third = open("Third role").translate(file);
  await tick();
  assert.equal(fake.requests.length, 5);
  fake.release();
  await tick();
  fake.release();
  assert.equal((await third.result()).complete, false);
  assert.equal(fake.requests.length, 6);
  await app.close();
});

const front = "---\ntorres-wiki: 1\ntarget: zh-CN\n---\n";
const table = front + "## Terms\n| Source | Translation | Note |\n|---|---|---|\n";
const wiki = table + "|sample|样本|noun|\n|branch|keep||";
const longWiki = wiki + "\n## Background\n" + "Context. ".repeat(600);

test("wiki errors identify the line without including the input", async () => {
  const fake = fakeProvider(),
    app = createTorres(config(fake.provider));
  for (const bad of [
    "private",
    front.replace("zh-CN", "private"),
    front + "## private",
    front + "## Style\n## Style",
    table + "|private||note|",
    wiki + "\n|sample|private||",
    front + "## Style\n" + "private".repeat(3000),
  ]) {
    assert.throws(
      () => app.openStream({ ...streamOptions, wiki: bad }),
      (e) =>
        e instanceof TorresError &&
        e.code === "input" &&
        /line \d+/.test(e.message) &&
        !e.message.includes("private"),
    );
  }
  assert.throws(
    () => app.openStream({ ...streamOptions, promptCache: "12h" } as typeof streamOptions),
    typed("input"),
  );
  assert.equal(fake.requests.length, 0);
  await app.close();
});

test("normalized wiki prefix is stable and only a matching translation changes the key", async () => {
  const fake = fakeProvider(),
    store = new MemoryStore(),
    app = createTorres(config(fake.provider, store));
  const reordered = (table + "| branch | keep | |\n| sample | 样本 | noun |").replaceAll(
    "\n",
    "  \r\n",
  );
  const open = (w: string) => app.openStream({ ...streamOptions, wiki: w });
  for (let i = 0; i < 14; i++) {
    const job = open(i % 2 ? wiki : reordered).translate({ ...file, source: "Example " + i });
    const [snapshot] = await collect(job);
    assert.ok(snapshot?.type === "snapshot");
    assert.match((await store.wikiDigest(snapshot.plan[0]!.key))!, /^[a-f0-9]{64}$/);
  }
  assert.equal(new Set(fake.requests.map((r) => r.instructions)).size, 1);
  assert.match(fake.requests[0]!.instructions, /branch → branch/);
  assert.ok(fake.requests.every((r) => !r.cachePrefix));
  const doc = { ...file, source: "A sample.\n\nA branch." };
  await open(wiki).translate(doc).result();
  const edited = wiki + "\n## Style\nConcise.";
  assert.ok((await open(edited).lookup(doc)).complete);
  assert.deepEqual(
    (await open(edited.replace("样本", "示例")).lookup(doc)).kept.map((k) => k.index),
    [0],
  );
  const overflow = wiki + "\n## Background\n" + "x".repeat(15980);
  for (const source of ["Sample here.", "Other text."])
    await open(overflow)
      .translate({ ...file, source })
      .result();
  const [hit, miss] = fake.requests.slice(-2);
  assert.equal(hit!.instructions, miss!.instructions);
  assert.doesNotMatch(hit!.instructions, /样本/);
  assert.match(hit!.input, /样本/);
  assert.doesNotMatch(miss!.input, /样本/);
  await app.close();
});

test("a cold prefix releases parallel work on first text before completion", async () => {
  const fake = fakeProvider(),
    first = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  let calls = 0;
  const app = createTorres(
    config({
      ...fake.provider,
      async *stream(req) {
        if (++calls === 1) {
          await first.promise;
          yield { type: "delta", text: " " };
          await finish.promise;
        }
        yield* fake.provider.stream(req);
      },
    }),
  );
  const stream = app.openStream({ ...streamOptions, wiki: longWiki });
  const job = stream.translate(many);
  await tick();
  assert.equal(calls, 1);
  first.resolve();
  await tick();
  assert.equal(calls, 2);
  finish.resolve();
  assert.ok((await job.result()).complete);
  assert.ok(fake.requests.every((r) => r.cachePrefix === "30m"));
  const off = app.openStream({ ...streamOptions, wiki: longWiki, promptCache: "off" });
  await off.translate(file).result();
  assert.equal(fake.requests.at(-1)!.cachePrefix, undefined);
  await app.close();
});

test("shifted, reordered, truncated and interrupted short cells stay drafts until retried", async () => {
  for (const mode of ["shift", "order", "truncated", "failure"]) {
    const fake = fakeProvider(),
      store = new MemoryStore();
    let calls = 0;
    const app = createTorres(
      config(
        {
          ...fake.provider,
          async *stream(req) {
            if (calls++) return yield* fake.provider.stream(req);
            const code = /<<(\w+) 1>>/.exec(req.input)![1];
            const indexes = mode === "shift" ? [1, 2] : mode === "order" ? [2, 1, 3] : [1, 2, 3];
            yield {
              type: "delta",
              text: indexes.map((i) => `<<${code} ${i}>>\n错位\n`).join("") + `<<${code} end>>`,
            };
            if (mode === "failure") throw new ProviderError("interrupted", "lost", true, 1);
            yield { type: "done", usage: null, truncated: mode === "truncated" };
          },
        },
        store,
      ),
    );
    const stream = app.openStream(streamOptions);
    const doc = { ...file, source: "| Red | Green | Blue |\n|---|---|---|" };
    const job = stream.translate(doc);
    const events = await collect(job);
    assert.ok(events.some((e) => e.type === "delta" && e.text.includes("错位")));
    assert.equal(calls, 2);
    assert.deepEqual(sentTo(fake.requests), [["Red", "Green", "Blue"]]);
    assert.ok((await job.result()).complete);
    assert.doesNotMatch((await stream.lookup(doc)).text, /错位/);
    await app.close();
  }
});

test("failed cold leader releases the next request and a lone visible block runs", async () => {
  const fake = fakeProvider();
  fake.failures.push(new ProviderError("unavailable", "lost", false, 1));
  const app = createTorres(config(fake.provider));
  const job = app
    .openStream({ ...streamOptions, wiki: longWiki })
    .translate({ ...many, mode: "lazy" });
  job.focus({ visible: [4] });
  for await (const event of job) if (event.type === "idle") break;
  assert.deepEqual(sentTo(fake.requests), [["Number 4."], ["Number 4."]]);
  job.cancel();
  await app.close();
});

test("a third incomplete batch falls back to isolated retries, failed checks go alone immediately", async () => {
  const fake = fakeProvider();
  const sent: string[][] = [];
  const app = createTorres(
    config({
      ...fake.provider,
      async *stream(req) {
        const blocks = sentTo([req])[0]!;
        sent.push(blocks);
        if (blocks.length === 1) return yield* fake.provider.stream(req);
        const code = /<<(\w+) 1>>/.exec(req.input)![1]!;
        if (blocks.length === 3)
          yield {
            type: "delta",
            text: `<<${code} 1>>\n错误\n<<${code} 2>>\n等待 9 秒\n<<${code} end>>`,
          };
        yield { type: "done", truncated: false, usage: null };
      },
    }),
  );
  const source = "Red\n\nWait 5 seconds.\n\nBlue";
  const result = await app
    .openStream(streamOptions)
    .translate({ ...file, source })
    .result();
  assert.ok(result.complete);
  assert.deepEqual(sent[0], source.split("\n\n"));
  assert.deepEqual(
    sent.filter((b) => b.length === 2),
    [
      ["Red", "Blue"],
      ["Red", "Blue"],
    ],
  );
  assert.deepEqual(
    sent
      .filter((b) => b.length === 1)
      .flat()
      .toSorted(),
    source.split("\n\n").toSorted(),
  );
  await app.close();
});

test("wiki headings in fences and escaped table pipes are literal", async () => {
  const fake = fakeProvider(),
    app = createTorres(config(fake.provider));
  const examples = [
    "## Examples",
    "````md",
    "# Title",
    "```",
    "## Terms",
    "````",
    "~~~",
    "# Other",
    "~~~",
  ].join("\n");
  const stream = app.openStream({
    ...streamOptions,
    wiki: table + "|cat\\|dog|猫\\|狗|left \\| right|\n" + examples + "\n## Style\nBrief.",
  });
  assert.ok((await stream.translate(file).result()).complete);
  const prefix = fake.requests[0]!.instructions;
  assert.ok(prefix.includes(examples));
  assert.ok(prefix.includes("cat|dog → 猫|狗 (left | right)"));
  assert.ok(prefix.includes("## Style\nBrief."));
  await app.close();
});

test("two incomplete replies for 64 table cells need only eight more requests", async () => {
  const fake = fakeProvider();
  const sizes: number[] = [];
  const app = createTorres(
    config({
      ...fake.provider,
      async *stream(req) {
        sizes.push(sentTo([req])[0]!.length);
        if (sizes.length > 2) return yield* fake.provider.stream(req);
        const code = /<<(\w+) 1>>/.exec(req.input)![1]!;
        yield { type: "delta", text: `<<${code} 1>>\n错位\n<<${code} end>>` };
        yield { type: "done", truncated: false, usage: null };
      },
    }),
  );
  const labels = Array.from({ length: 64 }, (_, i) => "Cell" + String.fromCharCode(0x4e00 + i));
  const source = "|" + labels.join("|") + "|\n|" + "---|".repeat(labels.length);
  const result = await app
    .openStream(streamOptions)
    .translate({ ...file, source, mode: "prefetch" })
    .result();
  assert.ok(result.complete);
  assert.doesNotMatch(result.text, /错位/);
  assert.deepEqual(sizes, [64, 64, ...Array(8).fill(8)]);
  await app.close();
});

test("ten held cells from an incomplete reply share a single retry", async () => {
  const fake = fakeProvider();
  const batches: string[][] = [];
  const app = createTorres(
    config({
      ...fake.provider,
      async *stream(req) {
        const blocks = sentTo([req])[0]!;
        batches.push(blocks);
        if (batches.length !== 2) return yield* fake.provider.stream(req);
        const code = /<<(\w+) 1>>/.exec(req.input)![1]!;
        yield {
          type: "delta",
          text:
            blocks
              .slice(1)
              .map((_, i) => `<<${code} ${i + 1}>>\n错位\n`)
              .join("") + `<<${code} end>>`,
        };
        yield { type: "done", truncated: false, usage: null };
      },
    }),
  );
  const labels = "Red Blue Green Pink Gray White Black Gold Silver Cyan Brown Orange Purple".split(
    " ",
  );
  const source = "|" + labels.join("|") + "|\n|" + "---|".repeat(labels.length);
  const result = await app
    .openStream(streamOptions)
    .translate({ ...file, source })
    .result();
  assert.ok(result.complete);
  assert.doesNotMatch(result.text, /错位/);
  assert.deepEqual(batches, [labels.slice(0, 3), labels.slice(3), labels.slice(3)]);
  await app.close();
});

test("a complete but shifted table retries held cells together and never writes a wrong cell", async () => {
  for (const anchor of ["2.8 s", "Run `x`", "[Guide](a.md)", "See CR-7"]) {
    const fake = fakeProvider();
    const saved: string[] = [];
    class Recording extends MemoryStore {
      override async saveTranslation(...args: Parameters<MemoryStore["saveTranslation"]>) {
        saved.push(args[1].translation);
        await super.saveTranslation(...args);
      }
    }
    const batches: string[][] = [];
    const app = createTorres(
      config(
        {
          ...fake.provider,
          async *stream(req) {
            const blocks = sentTo([req])[0]!;
            batches.push(blocks);
            if (batches.length !== 1) return yield* fake.provider.stream(req);
            const code = /<<(\w+) 1>>/.exec(req.input)![1]!;
            for (const [i, translation] of ["蓝色", "红色", "绿色"].entries())
              yield { type: "delta", text: `<<${code} ${i + 1}>>\n${translation}\n` };
            yield { type: "delta", text: `<<${code} end>>` };
            yield { type: "done", truncated: false, usage: null };
          },
        },
        new Recording(),
      ),
    );
    const cells = ["Red", anchor, "Blue"];
    const doc = { ...file, source: "|" + cells.join("|") + "|\n|---|---|---|" };
    const stream = app.openStream(streamOptions);
    const job = stream.translate(doc);
    const events = await collect(job);
    assert.ok(events.some((e) => e.type === "delta" && e.text.includes("蓝色")));
    assert.ok((await job.result()).complete);
    assert.deepEqual(batches, [cells, ["Red", "Blue"], [anchor]]);
    assert.deepEqual(saved.toSorted(), cells.map((c) => "译：" + c).toSorted());
    assert.equal(
      (await stream.lookup(doc)).text,
      "|译：Red|译：" + anchor + "|译：Blue|\n|---|---|---|",
    );
    await app.close();
  }
});
