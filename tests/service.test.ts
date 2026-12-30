import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { ServiceEvent, Submission } from "../src/api.ts";
import { createHandler } from "../src/http.ts";
import { type ModelRequest, type Provider, ProviderError, type Usage } from "../src/provider.ts";
import { type Profile, TranslationService } from "../src/service.ts";
import { sseJson } from "../src/sse.ts";
import { MemoryStore } from "../src/memory.ts";
import { Store } from "../src/store.ts";

interface StreamEvent {
  units: { translation: string }[];
  unit?: { index: number; status: string };
  degraded: string | null;
}
const USAGE: Usage = { input: 100, cachedInput: 0, cacheWrite: 0, output: 50, reasoning: 0 };
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
async function settle() {
  for (let i = 0; i < 20; i++) await tick();
}

/** Answers each block with "译：" and its source, once released. */
function fakeProvider(options: { hold?: boolean; edit?: (source: string) => string } = {}) {
  const requests: ModelRequest[] = [];
  const waiting: (() => void)[] = [];
  const failures: ProviderError[] = [];
  const provider: Provider = {
    id: "fake",
    enforcesOutputCap: true,
    async *stream(request) {
      requests.push(request);
      if (options.hold) await new Promise<void>((resolve) => waiting.push(resolve));
      const failure = failures.shift();
      if (failure) throw failure;
      const code = /<<(\w+) 1>>/.exec(request.input)![1]!;
      for (const [index, source] of blocksOf(request)) {
        yield { type: "delta", text: `<<${code} ${index}>>\n译：` };
        yield { type: "delta", text: `${options.edit?.(source) ?? source}\n` };
      }
      yield { type: "delta", text: `<<${code} end>>` };
      yield { type: "done", truncated: false, usage: USAGE };
    },
  };
  return { provider, requests, failures, release: () => waiting.shift()?.() };
}
function blocksOf(request: ModelRequest): [string, string][] {
  const code = /<<(\w+) 1>>/.exec(request.input)![1]!;
  const block = new RegExp(`<<${code} (\\d+)>>\\n([\\s\\S]*?)(?=\\n<<${code} |$)`, "g");
  return [...request.input.matchAll(block)].map((match) => [match[1]!, match[2]!]);
}
const sentTo = (requests: readonly ModelRequest[]) =>
  requests.map((request) => blocksOf(request).map(([, source]) => source));

const profile = (provider: Provider, over: Partial<Profile> = {}): Profile => ({
  account: "key-1",
  provider,
  model: "m",
  effort: "none",
  price: { input: 1, cachedInput: 0.1, cacheWrite: 1, output: 5 },
  limits: { dailyUsd: 10, monthlyUsd: 100 },
  concurrency: 1,
  targetLang: "zh-CN",
  notes: "",
  glossary: [],
  styleRevision: 1,
  ...over,
});
const document = (source: string, over: Partial<Submission> = {}): Submission => ({
  library: "repo",
  path: "a.md",
  lineage: "main",
  revision: 1,
  mode: "progressive",
  source,
  ...over,
});
const look = (visible: number[], nearby: number[] = [], seq = 1) => ({ seq, visible, nearby });
const paragraphs = (...texts: string[]) => texts.join("\n\n");
const P = Array.from(
  { length: 8 },
  (_, i) => `Paragraph number ${i} with a few plain words in it.`,
);

test("the screen comes first in a small request, then what is near, then the rest", async () => {
  const fake = fakeProvider();
  const service = new TranslationService(new Store(":memory:"));
  const { id, units } = await service.submit(
    "o",
    profile(fake.provider),
    document(paragraphs(...P)),
  );
  assert.equal(
    units.every((unit) => unit.status === "waiting"),
    true,
  );
  await settle();
  assert.equal(fake.requests.length, 0, "nothing is paid for before a reader looks");
  const events: ServiceEvent[] = [];
  service.subscribe("o", id, (event) => events.push(event));
  service.focus("o", id, "r", look([4, 5], [6]));
  await settle();
  assert.deepEqual(sentTo(fake.requests), [
    [P[4], P[5], P[6]],
    [P[0], P[1], P[2], P[3], P[7]],
  ]);
  assert.deepEqual(events.at(-1), {
    type: "idle",
    revision: events.at(-1)!.revision,
    complete: true,
  });
  const revisions = events.map((event) => event.revision);
  assert.deepEqual(
    revisions,
    revisions.toSorted((a, b) => a - b),
  );
  await service.close();
});

test("scrolling replaces queued work, lazy documents stop, and a closed reader stops the rest", async () => {
  const fake = fakeProvider({ hold: true });
  const service = new TranslationService(new Store(":memory:"));
  const { id } = await service.submit(
    "o",
    profile(fake.provider),
    document(paragraphs(...P), { mode: "lazy" }),
  );
  service.focus("o", id, "r", look([0]));
  service.focus("o", id, "r", look([1], [], 2));
  service.focus("o", id, "r", look([7], [], 3));
  service.focus("o", id, "r", look([2], [], 2));
  await settle();
  fake.release();
  await settle();
  assert.deepEqual(sentTo(fake.requests), [[P[0]], [P[7]]]);
  service.focus("o", id, "r", look([5], [], 4));
  service.leave("o", id, "r");
  fake.release();
  await settle();
  assert.equal(fake.requests.length, 2);
  assert.equal(service.focus("other owner", id, "r", look([1])), false);
  await service.close();
});

test("an edit sends only the changed unit with its old text, and a changed obligation shows no old text", async () => {
  const fake = fakeProvider();
  const store = new Store(":memory:");
  const service = new TranslationService(store);
  const rule = "The client MUST NOT send the token in a query string.";
  const first = await service.submit(
    "o",
    profile(fake.provider),
    document(paragraphs(P[0]!, P[1]!, rule)),
  );
  service.focus("o", first.id, "r", look([0, 1, 2]));
  await settle();
  const count = fake.requests.length;
  const edited = P[1]!.replace("a few plain words", "some plain words");
  const second = await service.submit(
    "o",
    profile(fake.provider),
    document(paragraphs("New.", P[0]!, edited, rule.replace(" NOT", "")), { revision: 2 }),
  );
  assert.deepEqual(
    second.units.map((unit) => [unit.status, unit.previous]),
    [
      ["waiting", undefined],
      ["verified", undefined],
      ["waiting", `译：${P[1]}`],
      ["waiting", undefined],
    ],
  );
  // Another branch: the old text helps the model but is not this reader's.
  const branch = await service.submit(
    "o",
    profile(fake.provider),
    document(paragraphs(P[0]!, edited), { lineage: "branch" }),
  );
  assert.equal(branch.units[1]!.previous, undefined);
  service.focus("o", second.id, "r", look([2]));
  await settle();
  const input = fake.requests[count]!.input;
  assert.match(input, / 1 was>>\nParagraph number 1 with a few/);
  assert.match(input, / 1 was translated>>\n译：Paragraph number 1 with a few/);
  await service.close();
});

test("two readers of the same text pay once, and owners stay apart", async () => {
  const fake = fakeProvider({ hold: true });
  const service = new TranslationService(new Store(":memory:"));
  const shared = profile(fake.provider, { concurrency: 4 });
  const open = async (owner: string, path: string) => {
    const { id } = await service.submit(owner, shared, document(P[0]!, { path }));
    service.focus(owner, id, "r", look([0]));
    return () => service.subscribe(owner, id, () => {})!.snapshot.units[0]!.status;
  };
  const states = await Promise.all([open("o", "a.md"), open("o", "b.md"), open("other", "a.md")]);
  await settle();
  assert.equal(fake.requests.length, 2);
  fake.release();
  fake.release();
  await settle();
  assert.deepEqual(
    states.map((state) => state()),
    ["verified", "verified", "verified"],
  );
  await service.close();
});

test("a rejected unit is tried once more alone, is not stored, and is not paid for on the next edit", async () => {
  const bad = "Wait 30 seconds before the next attempt.";
  const fake = fakeProvider({ edit: (source) => source.replace("30", "20") });
  const store = new Store(":memory:");
  const service = new TranslationService(store);
  const first = await service.submit("o", profile(fake.provider), document(paragraphs(P[0]!, bad)));
  service.focus("o", first.id, "r", look([0, 1]));
  await settle();
  assert.deepEqual(sentTo(fake.requests), [[P[0], bad], [bad]]);
  const state = () => service.subscribe("o", first.id, () => {})!.snapshot.units[1]!;
  assert.deepEqual([state().status, state().reason], ["unverified", "numbers: missing 30"]);
  const next = await service.submit(
    "o",
    profile(fake.provider),
    document(paragraphs(bad, "Added."), { revision: 2 }),
  );
  service.focus("o", next.id, "r", look([0]));
  await settle();
  assert.deepEqual(sentTo(fake.requests).slice(2), [["Added."]]);
  service.retranslate("o", first.id, [1]);
  await settle();
  assert.equal(state().generation, 1);
  assert.deepEqual(sentTo(fake.requests).slice(3), [[bad], [bad]], "an explicit retry asks again");
  await service.close();
});

test("a budget stop is reported once and spends nothing", async () => {
  const fake = fakeProvider();
  const service = new TranslationService(new Store(":memory:"));
  const poor = profile(fake.provider, { limits: { dailyUsd: 0.000001, monthlyUsd: 1 } });
  const { id } = await service.submit("o", poor, document(P[0]!));
  const events: ServiceEvent[] = [];
  service.subscribe("o", id, (event) => events.push(event));
  service.focus("o", id, "r", look([0]));
  service.focus("o", id, "r", look([0], [], 2));
  await settle();
  assert.equal(fake.requests.length, 0);
  assert.deepEqual(
    events.map((event) => event.type),
    ["degraded"],
  );
  await service.close();
});

test("a rejected key stops the account until someone retries, and keeps cached text", async () => {
  const fake = fakeProvider();
  const service = new TranslationService(new Store(":memory:"));
  fake.failures.push(new ProviderError("authentication", "HTTP 401", false));
  const { id } = await service.submit("o", profile(fake.provider), document(paragraphs(...P)));
  service.focus("o", id, "r", look([0]));
  await settle();
  const snapshot = () => service.subscribe("o", id, () => {})!.snapshot;
  assert.deepEqual([fake.requests.length, snapshot().degraded], [1, "authentication"]);
  service.retranslate("o", id, [0]);
  await settle();
  assert.equal(snapshot().degraded, null);
  assert.equal(
    snapshot().units.every((unit) => unit.status === "verified"),
    true,
  );
  await service.close();
});

test("prefetch leaves one slot free and waits for readers", async () => {
  const fake = fakeProvider({ hold: true });
  const service = new TranslationService(new Store(":memory:"));
  const two = profile(fake.provider, { concurrency: 2 });
  const long = P.map((text) => `${text} ${"More words follow here. ".repeat(40)}`.trim());
  await service.submit(
    "o",
    two,
    document(paragraphs(...long), { path: "later.md", mode: "prefetch" }),
  );
  await settle();
  assert.equal(fake.requests.length, 1);
  const { id } = await service.submit("o", two, document(P[0]!));
  service.focus("o", id, "r", look([0]));
  await settle();
  assert.deepEqual(sentTo(fake.requests)[1], [P[0]]);
  const closing = service.close();
  while (fake.requests.length && (await Promise.race([closing.then(() => true), tick()])) !== true)
    fake.release();
});

test("the HTTP API returns the plan, streams a snapshot and live results, and checks its caller", async () => {
  const fake = fakeProvider();
  const service = new TranslationService(new Store(":memory:"));
  const client = { owner: "o", profile: profile(fake.provider) };
  const server = createServer(
    createHandler({
      service,
      authenticate: (request) => (request.headers.authorization === "Bearer good" ? client : null),
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/translations`;
  const call = (path: string, method = "GET", body?: unknown, token = "good") =>
    fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  try {
    const source = paragraphs(P[0]!, P[1]!);
    assert.equal((await call("", "POST", document(source), "bad")).status, 401);
    assert.equal((await call("", "POST", { ...document(source), mode: "?" })).status, 400);
    const created = await call("", "POST", {
      ...document(source, { mode: "lazy" }),
      focus: { reader: "r", ...look([0]) },
    });
    const { id, units, states } = (await created.json()) as {
      id: string;
      units: { from: number; to: number }[];
      states: { index: number }[];
    };
    assert.deepEqual(
      units.map((unit) => source.slice(unit.from, unit.to)),
      P.slice(0, 2),
    );
    assert.deepEqual(
      states.map((state) => state.index),
      [0],
    );
    await settle();
    const stream = await call(`/${id}/events?reader=r`);
    const events = sseJson(stream.body!);
    const next = async () => (await events.next()).value as StreamEvent;
    assert.equal((await next()).units[0]!.translation, `译：${P[0]}`);
    assert.equal((await next()).degraded, null);
    assert.equal(
      (await call(`/${id}/focus`, "PUT", { reader: "r", ...look([1], [], 2) })).status,
      204,
    );
    let event = await next();
    while (event.unit?.status !== "verified") event = await next();
    assert.equal(event.unit?.index, 1);
    await events.return(undefined);
    assert.equal((await call(`/${"0".repeat(32)}/events`)).status, 404);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await service.close();
  }
});

test("erasing a library leaves no text of it on disk and spares every other document", async () => {
  const directory = mkdtempSync(join(tmpdir(), "torres-"));
  const path = join(directory, "torres.db");
  const onDisk = (words: string) =>
    [path, `${path}-wal`].some((file) => existsSync(file) && readFileSync(file).includes(words));
  const fake = fakeProvider();
  const store = new Store(path);
  const service = new TranslationService(store);
  const p = profile(fake.provider);
  const read = async (owner: string, over: Partial<Submission>, ...texts: string[]) => {
    const { id, units } = await service.submit(owner, p, document(paragraphs(...texts), over));
    service.focus(owner, id, "r", look(units.map((unit) => unit.index)));
    await settle();
    return id;
  };
  const long = `Secret long words ${"and more of them ".repeat(1_000)}`.trim();
  try {
    await read("o", { library: "gone" }, "Secret old words.", "Shared words.");
    await read("o", { library: "gone", revision: 2 }, "Secret middle words.", "Shared words.");
    await read("o", { library: "gone", revision: 3 }, "Secret new words.", long, "Shared words.");
    const kept = await read("o", { library: "kept" }, "Shared words.", "Kept words.");
    await read("p", { library: "gone" }, "Words of another owner.");
    for (const words of ["Secret old", "Secret middle", "Secret new", "Secret long"])
      assert.equal(onDisk(words), true, words);
    const { requests } = (await service.usage(p)).days[0]!;

    assert.equal(await service.erase("o", "gone"), true);
    assert.equal(onDisk("Secret"), false);
    assert.equal(statSync(`${path}-wal`).size, 0);
    assert.equal(await service.erase("o", "gone"), true, "repeating it is fine");
    assert.equal(await service.erase("o", "never seen"), true);
    assert.equal((await service.usage(p)).days[0]!.requests, requests, "the cost still counts");
    assert.equal(service.focus("o", kept, "r", look([0], [], 2)), true);

    const paid = fake.requests.length;
    await read("o", { library: "kept", path: "b.md" }, "Shared words.", "Kept words.");
    await read("p", { library: "gone", path: "b.md" }, "Words of another owner.");
    assert.equal(fake.requests.length, paid, "other documents keep their translations");
  } finally {
    await service.close();
    await store.close();
    rmSync(directory, { recursive: true });
  }
});

test("a reply that arrives after an erase is kept only for the owner's other documents", async () => {
  const fake = fakeProvider({ hold: true });
  const store = new Store(":memory:");
  const service = new TranslationService(store);
  const p = profile(fake.provider, { concurrency: 2 });
  const gone = await service.submit("o", p, document("Secret.\n\nShared.", { library: "gone" }));
  const kept = await service.submit("o", p, document("Shared.", { library: "kept" }));
  let ended = 0;
  const events: ServiceEvent[] = [];
  service.subscribe(
    "o",
    gone.id,
    (event) => events.push(event),
    () => ended++,
  );
  service.focus("o", gone.id, "r", look([0, 1]));
  service.focus("o", kept.id, "r", look([0]));
  await settle();
  assert.equal(fake.requests.length, 1);
  const seen = events.length;

  assert.equal(await service.erase("o", "gone"), true);
  assert.equal(ended, 1);
  assert.equal(
    service.subscribe("o", gone.id, () => {}),
    undefined,
  );
  assert.equal(service.retranslate("o", gone.id, [0]), false);
  fake.release();
  await settle();
  assert.equal(events.length, seen, "nothing more is announced");
  assert.equal(fake.requests.length, 1, "nothing more is asked for");
  const keys = [...gone.plan, ...kept.plan].map((unit) => unit.key);
  assert.deepEqual([...(await store.translations(keys)).values()], ["译：Shared."]);
  await service.close();
});

test("an erase forgets rejected answers, and a failing reply starts no new request", async () => {
  const fake = fakeProvider({ edit: () => "`invented`" });
  const service = new TranslationService(new Store(":memory:"));
  const p = profile(fake.provider);
  const read = async () => {
    const { id } = await service.submit("o", p, document("Secret words here."));
    service.focus("o", id, "r", look([0]));
    await settle();
  };
  await read();
  assert.equal(fake.requests.length, 2);
  await service.erase("o", "repo");
  await read();
  assert.equal(fake.requests.length, 4, "the old answer is not shown again");
  await service.close();

  const held = fakeProvider({ hold: true });
  held.failures.push(new ProviderError("interrupted", "lost", true));
  const other = new TranslationService(new Store(":memory:"));
  const { id } = await other.submit("o", profile(held.provider), document("Secret words here."));
  other.focus("o", id, "r", look([0]));
  await settle();
  await other.erase("o", "repo");
  held.release();
  await settle();
  assert.equal(held.requests.length, 1);
  await other.close();
});

test("the erase route ends streams and answers 503 while another reader holds the log", async () => {
  const directory = mkdtempSync(join(tmpdir(), "torres-"));
  const path = join(directory, "torres.db");
  const store = new Store(path);
  const service = new TranslationService(store);
  const p = profile(fakeProvider().provider);
  const server = createServer(
    createHandler({
      service,
      authenticate: ({ headers }) =>
        headers.authorization ? { owner: headers.authorization, profile: p } : null,
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const call = (url: string, method = "GET", owner = "o", body?: unknown) =>
    fetch(`${base}${url}`, {
      method,
      headers: { authorization: owner },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const other = new DatabaseSync(path);
  try {
    const submitted = await call("/translations", "POST", "o", document("Secret words."));
    const { id } = (await submitted.json()) as { id: string };
    const stream = await call(`/translations/${id}/events?reader=r`);
    const ended = stream.text().then(
      () => true,
      () => true,
    );
    for (const url of [
      "/documents",
      "/documents?library=",
      `/documents?library=${"x".repeat(501)}`,
    ])
      assert.equal((await call(url, "DELETE")).status, 400);
    assert.equal((await call("/documents?library=repo", "DELETE", "p")).status, 204);
    assert.equal((await call(`/translations/${id}/events`)).status, 200, "another owner's stays");

    const odd = await call("/translations", "POST", "o", document("x", { library: "\ud800" }));
    assert.equal(odd.status, 400, "a name that the database would change");

    other.exec("BEGIN IMMEDIATE");
    assert.equal((await call("/documents?library=repo", "DELETE")).status, 503);
    other.exec("ROLLBACK");
    other.exec("BEGIN");
    other.prepare("SELECT count(*) FROM documents").get();
    assert.equal((await call("/documents?library=repo", "DELETE")).status, 503);
    assert.equal(await ended, true);
    assert.equal((await call(`/translations/${id}/events`)).status, 404);
    other.exec("COMMIT");
    assert.equal((await call("/documents?library=repo", "DELETE")).status, 204);
    assert.equal(readFileSync(path).includes("Secret words"), false);
  } finally {
    other.close();
    server.closeAllConnections();
    server.close();
    await service.close();
    await store.close();
    rmSync(directory, { recursive: true });
  }
});

function gate() {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  return {
    entered: entered.promise,
    release: release.resolve,
    wait: () => {
      entered.resolve();
      return release.promise;
    },
  };
}

test("overlapping submits and dispatches share one plan and one reservation per key", async () => {
  const store = new MemoryStore();
  const version = gate(),
    reservation = gate();
  const save = store.saveVersion.bind(store),
    reserve = store.startAttempt.bind(store);
  let versions = 0,
    calls = 0;
  store.saveVersion = async (...args) => {
    versions++;
    await version.wait();
    return save(...args);
  };
  store.startAttempt = async (...args) => {
    calls++;
    await reservation.wait();
    return reserve(...args);
  };
  const fake = fakeProvider({ hold: true });
  const p = profile(fake.provider, { concurrency: 2 });
  const service = new TranslationService(store);
  const open = () => service.submit("o", p, document(P[0]!));
  const first = open();
  await version.entered;
  const second = open();
  version.release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.id, b.id);
  assert.equal(versions, 1);
  const c = await service.submit("o", p, document(P[0]!, { path: "b" }));
  service.focus("o", a.id, "r", look([0]));
  await reservation.entered;
  service.focus("o", b.id, "s", look([0]));
  service.focus("o", c.id, "r", look([0]));
  reservation.release();
  await settle();
  assert.equal(calls, 1);
  assert.equal(fake.requests.length, 1);
  fake.release();
  await service.close();
  for (const id of [a.id, c.id])
    assert.equal(service.subscribe("o", id, () => {})!.snapshot.units[0]!.status, "verified");
});

test("pending lookup respects retranslation, subscriptions, new focus and leave", async () => {
  const store = new MemoryStore(),
    lookup = gate();
  const fake = fakeProvider(),
    service = new TranslationService(store);
  const { id, plan } = await service.submit(
    "o",
    profile(fake.provider),
    document(paragraphs(...P), { mode: "lazy" }),
  );
  store.translations = async () => {
    await lookup.wait();
    return new Map([[plan[0]!.key, "old"]]);
  };
  service.focus("o", id, "r", look([0]));
  await lookup.entered;
  const events: ServiceEvent[] = [];
  const sub = service.subscribe("o", id, (e) => events.push(e))!;
  assert.equal(sub.snapshot.units[0]!.status, "waiting");
  service.retranslate("o", id, [0]);
  service.focus("o", id, "r", look([1], [], 2));
  service.leave("o", id, "r");
  lookup.release();
  await settle();
  assert.deepEqual(sentTo(fake.requests), [[P[0]]]);
  assert.ok(events.every((e, i) => e.revision === sub.snapshot.revision + i + 1));
  assert.ok(events.every((e) => e.type !== "unit" || e.unit.generation === 1));
  assert.equal(events.at(-1)?.type, "idle");
  await service.close();
});

test("erase follows a pending version or translation save and removes all traces", async () => {
  for (const stage of ["version", "text"]) {
    const store = new MemoryStore(),
      delay = gate();
    const version = store.saveVersion.bind(store),
      save = store.saveTranslation.bind(store);
    if (stage === "version")
      store.saveVersion = async (...args) => {
        await delay.wait();
        return version(...args);
      };
    else
      store.saveTranslation = async (...args) => {
        await delay.wait();
        return save(...args);
      };
    const fake = fakeProvider(),
      service = new TranslationService(store);
    const input = document(P[0]!, { mode: "prefetch" });
    const pending = service.submit("o", profile(fake.provider), input);
    await delay.entered;
    const erased = service.erase("o", input.library);
    delay.release();
    const { plan } = await pending;
    assert.equal(await erased, true);
    await service.close();
    assert.equal(service.load().documents, 0);
    assert.equal((await store.translations([plan[0]!.key])).size, 0);
    assert.equal(
      await store.baseFor(
        { owner: "o", library: input.library, path: input.path, targetLang: "zh-CN" },
        { lineage: input.lineage, revision: 2, digest: "new", units: plan },
      ),
      undefined,
    );
  }
});

test("close drains saves before verification and cancels unstarted reservations", async () => {
  for (const stage of ["reserve", "save"]) {
    const store = new MemoryStore(),
      delay = gate();
    const reserve = store.startAttempt.bind(store),
      save = store.saveTranslation.bind(store);
    let saved = false;
    if (stage === "reserve")
      store.startAttempt = async (...args) => {
        const id = await reserve(...args);
        await delay.wait();
        return id;
      };
    else
      store.saveTranslation = async (...args) => {
        await delay.wait();
        await save(...args);
        saved = true;
      };
    const fake = fakeProvider(),
      service = new TranslationService(store),
      p = profile(fake.provider);
    const { id } = await service.submit("o", p, document(paragraphs(...P)));
    const seen: boolean[] = [];
    service.subscribe("o", id, (e) => {
      if (e.type === "unit" && e.unit.status === "verified") seen.push(saved);
    });
    service.focus("o", id, "r", look([0]));
    await delay.entered;
    let closed = false;
    const closing = service.close().then(() => {
      closed = true;
    });
    await tick();
    assert.equal(closed, false);
    assert.deepEqual(seen, []);
    await assert.rejects(service.submit("o", p, document(P[1]!)));
    delay.release();
    await closing;
    assert.equal(fake.requests.length, stage === "reserve" ? 0 : 1);
    if (stage === "reserve") assert.equal((await store.spent(p.account)).dayUsd, 0);
    else assert.deepEqual(seen, [true, true, true]);
  }
});

test("storage failures release claims and unknown attempts retain the full reservation", async () => {
  for (const stage of [
    "translations",
    "startAttempt",
    "saveTranslation",
    "settleAttempt",
    "abandonAttempt",
  ] as const) {
    const store = new MemoryStore(),
      delay = gate();
    const fake = fakeProvider(),
      service = new TranslationService(store),
      p = profile(fake.provider);
    const { id } = await service.submit("o", p, document(P[0]!));
    if (stage === "abandonAttempt")
      fake.failures.push(new ProviderError("interrupted", "lost", true));
    store[stage] = async () => {
      await delay.wait();
      throw new Error("offline");
    };
    service.focus("o", id, "r", look([0]));
    await delay.entered;
    const reserved = (await store.spent(p.account)).dayUsd;
    delay.release();
    await service.close();
    assert.notEqual(service.subscribe("o", id, () => {})!.snapshot.units[0]!.status, "translating");
    if (fake.requests.length) assert.ok(reserved > 0);
    assert.equal((await store.spent(p.account)).dayUsd, reserved);
  }
});

test("a superseded reservation is released and simultaneous focus respects both limits", async () => {
  for (const budget of [false, true]) {
    const fake = fakeProvider({ hold: true }),
      store = new MemoryStore(),
      delay = gate();
    const p = profile(fake.provider, { concurrency: budget ? 2 : 1 });
    const service = new TranslationService(store);
    const reserve = store.startAttempt.bind(store);
    store.startAttempt = async (a, limits) => {
      if (budget) limits.dailyUsd = a.reservedUsd;
      const attempt = await reserve(a, limits);
      await delay.wait();
      return attempt;
    };
    const a = await service.submit("o", p, document(P[0]!));
    const b = await service.submit("o", p, document(P[1]!));
    service.focus("o", a.id, "r", look([0]));
    await delay.entered;
    service.retranslate("o", a.id, [0]);
    service.focus("o", b.id, "r", look([0]));
    delay.release();
    await settle();
    assert.equal(fake.requests.length, 1);
    const usage = await service.usage(p);
    assert.deepEqual(
      usage.recent.map((r) => r.state),
      ["running", "refused"],
    );
    assert.equal(usage.stopped, budget ? "budget" : null);
    assert.ok(usage.spent.dayUsd <= p.limits.dailyUsd);
    fake.release();
    await service.close();
    const state = service.subscribe("o", a.id, () => {})!.snapshot.units[0]!;
    assert.equal(state.generation, 1);
    assert.equal(state.status, "verified");
  }
});

test("a failed reservation cannot fail a newer generation", async () => {
  const fake = fakeProvider(),
    store = new MemoryStore(),
    delay = gate();
  const service = new TranslationService(store);
  const reserve = store.startAttempt.bind(store);
  store.startAttempt = async () => {
    await delay.wait();
    throw new Error("offline");
  };
  const { id } = await service.submit("o", profile(fake.provider), document(P[0]!));
  service.focus("o", id, "r", look([0]));
  await delay.entered;
  service.retranslate("o", id, [0]);
  store.startAttempt = reserve;
  delay.release();
  await settle();
  await service.close();
  assert.equal(fake.requests.length, 1);
  const state = service.subscribe("o", id, () => {})!.snapshot.units[0]!;
  assert.equal(state.generation, 1);
  assert.equal(state.status, "verified");
});

test("close drains a pending submit even when a concurrent read fails", async () => {
  const store = new MemoryStore(),
    delay = gate(),
    fake = fakeProvider();
  const service = new TranslationService(store),
    p = profile(fake.provider);
  const save = store.saveVersion.bind(store);
  store.saveVersion = async (...args) => {
    await delay.wait();
    await save(...args);
  };
  store.spent = async () => {
    throw new Error("offline");
  };
  const pending = service.submit("o", p, document(P[0]!, { mode: "prefetch" }));
  await delay.entered;
  const failed = assert.rejects(service.usage(p));
  let closed = false;
  const closing = service.close().then(() => {
    closed = true;
  });
  await failed;
  assert.equal(closed, false);
  delay.release();
  await closing;
  await pending;
  assert.equal(fake.requests.length, 0);
});
