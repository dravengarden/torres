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
                `<<${code} 1>>\n译：${file.source}\n${end}` +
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
      const result = await stream.translate(file).result();
      await tick();
      assert.ok(aborted);
      if (tail === "silent") assert.ok(performance.now() - start >= 4900);
      assert.ok(result.complete);
      assert.deepEqual(await stream.lookup(file), result);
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
