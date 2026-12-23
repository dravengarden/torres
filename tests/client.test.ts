import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { Submission } from "../src/api.ts";
import { type ReaderOptions, rowOf, TranslationReader } from "../src/client.ts";
import { createHandler } from "../src/http.ts";
import type { Provider } from "../src/provider.ts";
import { type Profile, TranslationService } from "../src/service.ts";
import { Store } from "../src/store.ts";
import { DisplayGate, focusFor } from "../src/viewport.ts";

const P = Array.from({ length: 6 }, (_, i) => `Paragraph number ${i} has some plain words.`);
const doc = (texts: string[], revision = 1): Submission => ({
  library: "repo",
  path: "a.md",
  lineage: "main",
  revision,
  mode: "lazy",
  source: texts.join("\n\n"),
});

/** Sends half of each block, then waits for `release` when held. */
function fake() {
  const sent: string[] = [];
  const gates: (() => void)[] = [];
  const control = { hold: false, sent, release: () => gates.shift()?.() };
  const provider: Provider = {
    id: "fake",
    enforcesOutputCap: true,
    async *stream({ input }) {
      const code = /<<(\w+) 1>>/.exec(input)![1]!;
      const blocks = new RegExp(`<<${code} (\\d+)>>\\n([\\s\\S]*?)(?=\\n<<${code} |$)`, "g");
      for (const [, index, source] of input.matchAll(blocks)) {
        sent.push(source!);
        yield { type: "delta", text: `<<${code} ${index}>>\n译文：` };
        if (control.hold) await new Promise<void>((resolve) => gates.push(resolve));
        yield { type: "delta", text: `${source}\n` };
      }
      yield { type: "delta", text: `<<${code} end>>` };
      yield {
        type: "done",
        truncated: false,
        usage: { input: 1, cachedInput: 0, cacheWrite: 0, output: 1, reasoning: 0 },
      };
    },
  };
  return { control, provider };
}

async function until(what: string, check: () => boolean) {
  const end = Date.now() + 3_000;
  while (!check()) {
    if (Date.now() > end) assert.fail(`timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

async function host() {
  const { control, provider } = fake();
  const profile: Profile = {
    account: "key",
    provider,
    model: "m",
    effort: "none",
    price: { input: 1, cachedInput: 1, cacheWrite: 1, output: 1 },
    limits: { dailyUsd: 10, monthlyUsd: 10 },
    concurrency: 1,
    targetLang: "zh-CN",
    notes: "",
    glossary: [],
    styleRevision: 1,
  };
  const store = new Store(":memory:");
  const calls: string[] = [];
  let authorized = true;
  let service: TranslationService;
  let handler: ReturnType<typeof createHandler>;
  const restart = () => {
    service = new TranslationService(store);
    handler = createHandler({
      service,
      authenticate: () => (authorized ? { owner: "o", profile } : null),
    });
  };
  restart();
  const server: Server = createServer((request, response) => {
    calls.push(`${request.method} ${request.url!.replace(/[0-9a-f-]{32,36}/g, "*")}`);
    handler(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const readers: TranslationReader[] = [];
  return {
    control,
    calls,
    restart,
    revoke: () => (authorized = false),
    drop: () => server.closeAllConnections(),
    reader(options: Partial<ReaderOptions> = {}) {
      const reader = new TranslationReader({
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/translations`,
        focusDelayMs: 1,
        retryDelayMs: 5,
        ...options,
      });
      readers.push(reader);
      return reader;
    },
    async [Symbol.asyncDispose]() {
      for (const reader of readers) reader.close();
      control.hold = false;
      for (let i = 0; i < 20; i++) control.release();
      await service.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("a reader translates what it focuses and follows the scroll", async () => {
  await using h = await host();
  const changed = new Set<number>();
  const reader = h.reader({ onRows: (rows) => rows.forEach((row) => changed.add(row)) });
  reader.open(doc(P), { visible: [2], nearby: [] });
  await until("the focused row", () => reader.row(2).view === "current");
  assert.equal(reader.row(2).text, `译文：${P[2]}`);
  assert.equal(reader.row(0).view, "source");
  await until("a connection", () => reader.status.connection === "live");
  for (const at of [3, 4, 5]) reader.focus({ visible: [at], nearby: [] });
  await until("the last focus", () => reader.row(5).view === "current");
  assert.deepEqual(h.control.sent, [P[2], P[5]], "positions passed in between cost nothing");
  assert.deepEqual(
    [...changed].toSorted((a, b) => a - b),
    [2, 5],
  );
  assert.equal(h.calls.filter((call) => call.startsWith("PUT")).length, 1);
});

test("a late or reconnected reader gets the whole draft", async () => {
  await using h = await host();
  h.control.hold = true;
  const first = h.reader();
  first.open(doc(P), { visible: [0], nearby: [] });
  await until("a draft", () => first.row(0).view === "provisional");
  const second = h.reader();
  second.open(doc(P), { visible: [0], nearby: [] });
  await until("the same draft", () => second.row(0).text === "译文：");
  h.drop();
  await until("a loss", () => first.status.connection === "offline");
  await until("a new connection", () => first.status.connection === "live");
  assert.deepEqual(first.row(0), { view: "provisional", text: "译文：" });
  h.control.release();
  await until("both results", () =>
    [first, second].every((reader) => reader.row(0).view === "current"),
  );
  assert.deepEqual(h.control.sent, [P[0]]);
});

test("a restarted service gets the document again and nothing is paid twice", async () => {
  await using h = await host();
  const views: string[] = [];
  const reader: TranslationReader = h.reader({ onRows: () => views.push(reader.row(0).view) });
  reader.open(doc(P), { visible: [0], nearby: [] });
  await until("a result", () => reader.row(0).view === "current");
  views.length = 0;
  h.restart();
  h.drop();
  await until("a second submission", () => h.calls.filter((c) => c.startsWith("POST")).length > 1);
  await until("a connection", () => reader.status.connection === "live");
  assert.equal(
    views.every((view) => view === "current"),
    true,
  );
  reader.focus({ visible: [1], nearby: [] });
  await until("a new row", () => reader.row(1).view === "current");
  assert.deepEqual(h.control.sent, [P[0], P[1]]);
});

test("a new version keeps unchanged rows and shows old text while one updates", async () => {
  await using h = await host();
  const reader = h.reader();
  reader.open(doc(P), { visible: [0, 1], nearby: [] });
  await until("both rows", () => [0, 1].every((i) => reader.row(i).view === "current"));
  h.control.hold = true;
  const edited = P[1]!.replace("some plain", "many plain");
  let shown: string[] = [];
  const next = h.reader({ onUnits: () => (shown = [0, 1].map((i) => next.row(i).view)) });
  next.open(doc(P), { visible: [0, 1], nearby: [] });
  await until("known rows", () => next.row(1).view === "current");
  next.open(doc([P[0]!, edited, ...P.slice(2)], 2), { visible: [0, 1], nearby: [] });
  await until("the new plan", () => shown[1] === "updating");
  assert.deepEqual(shown, ["current", "updating"]);
  assert.equal(next.row(1).text, `译文：${P[1]}`);
  await until("the request", () => h.control.sent.includes(edited));
  h.control.release();
  await until("the update", () => next.row(1).text === `译文：${edited}`);
});

test("opening the same document again and a lost focus request do not strand a reader", async () => {
  await using h = await host();
  let lose = 1;
  const reader = h.reader({
    fetch: (input, init) =>
      init?.method === "PUT" && lose-- > 0
        ? Promise.reject(new TypeError("network"))
        : fetch(input, init),
  });
  reader.open(doc(P), { visible: [0], nearby: [] });
  await until("a result", () => reader.row(0).view === "current");
  reader.open(doc(P), { visible: [1], nearby: [] });
  await until("the second opening", () => reader.row(1).view === "current");
  await until("a connection", () => reader.status.connection === "live");
  reader.focus({ visible: [2], nearby: [] });
  await until("the repeated focus", () => reader.row(2).view === "current");
  assert.deepEqual(h.control.sent, P.slice(0, 3));
});

test("a refused reader stops, and retranslation replaces a row once it is checked", async () => {
  await using h = await host();
  const reader = h.reader();
  assert.equal(await reader.retranslate([0]), false);
  reader.open(doc(P), { visible: [0], nearby: [] });
  await until("a connection", () => reader.status.connection === "live");
  await until("a result", () => reader.row(0).view === "current");
  assert.equal(await reader.retranslate([0]), true);
  await until("a second request", () => h.control.sent.length === 2);
  await until("a second result", () => reader.row(0).view === "current");
  h.revoke();
  h.drop();
  await until("refusal", () => reader.status.connection === "refused");
  assert.equal(reader.row(0).view, "current");
  const calls = h.calls.length;
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(h.calls.length, calls);
});

test("a row never presents unchecked or old text as current", () => {
  const unit = { index: 0, generation: 0 };
  assert.deepEqual(rowOf({ ...unit, status: "translating", draft: "新", previous: "旧" }), {
    view: "updating",
    text: "旧",
  });
  assert.deepEqual(
    rowOf({ ...unit, status: "unverified", translation: "错", reason: "numbers: missing 5" }),
    { view: "unverified", text: "错", reason: "numbers: missing 5" },
  );
  assert.deepEqual(rowOf({ ...unit, status: "translating" }), { view: "source" });
});

test("read-ahead follows speed and direction and pauses during a fling", () => {
  const rows = Array.from({ length: 100 }, (_, index) => ({
    index,
    top: index * 100,
    bottom: index * 100 + 100,
  }));
  const at = (velocity: number) => focusFor(rows, { top: 5_000, height: 500, velocity });
  assert.deepEqual(at(0), {
    visible: [50, 51, 52, 53, 54],
    nearby: [49, 55, 48, 56, 47, 57, 58, 59],
  });
  const down = at(1)!;
  assert.equal(Math.max(...down.nearby), 69);
  const up = at(-1)!;
  assert.equal(Math.min(...up.nearby), 35);
  assert.equal(Math.max(...at(2.4)!.nearby), 74, "at most four screens");
  assert.equal(at(3), null);
  assert.equal(at(-3), null);
});

test("results wait while they could move what is being read", () => {
  const gate = new DisplayGate();
  const held = new Set([4]);
  assert.deepEqual(gate.release([1, 3, 4, 9], { moving: true, lastVisible: 5, held }), [9]);
  assert.deepEqual(gate.release([], { moving: false, lastVisible: 5, held }), [1, 3]);
  assert.deepEqual(gate.release([], { moving: false, lastVisible: 5, held: new Set() }), [4]);
  gate.release([1], { moving: true, lastVisible: 5, held });
  gate.clear();
  assert.deepEqual(gate.release([], { moving: false, lastVisible: 5, held }), []);
});
