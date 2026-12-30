import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TranslationReader } from "../src/client.ts";
import { createConsole, parseConsoleConfig } from "../src/console.ts";
import { createHandler } from "../src/http.ts";
import type { Provider } from "../src/provider.ts";
import { type Profile, TranslationService } from "../src/service.ts";
import { Store } from "../src/store.ts";

const TOKEN = "t".repeat(64);
const provider: Provider = {
  id: "fake",
  enforcesOutputCap: true,
  async *stream({ input }) {
    const code = /<<(\w+) 1>>/.exec(input)![1]!;
    yield { type: "delta", text: `<<${code} 1>>\n一段文字。\n<<${code} end>>` };
    const usage = { input: 1000, cachedInput: 0, cacheWrite: 0, output: 200, reasoning: 0 };
    yield { type: "done", truncated: false, usage };
  },
};
const profile: Profile = {
  account: "key",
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
};

async function listen(server: ReturnType<typeof createServer>) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

async function setup() {
  const directory = mkdtempSync(join(tmpdir(), "torres-console-"));
  mkdirSync(join(directory, "assets"));
  writeFileSync(join(directory, "index.html"), "<!doctype html><title>Torres</title>");
  writeFileSync(join(directory, "assets/app-1a2b.js"), "1");
  writeFileSync(join(directory, "notes.txt"), "not served");
  const store = new Store(":memory:");
  const service = new TranslationService(store);
  const api = createServer(
    createHandler({
      service,
      authenticate: ({ headers }) =>
        headers.authorization === `Bearer ${TOKEN}` ? { owner: "console/u1", profile } : null,
    }),
  );
  const target = `http://127.0.0.1:${await listen(api)}`;
  const start = async (token: string) => {
    const allowedHosts: string[] = [];
    const web = createServer((request, response) =>
      createConsole({ service: target, allowedHosts }, token, directory)(request, response),
    );
    const host = `127.0.0.1:${await listen(web)}`;
    allowedHosts.push(host);
    return { web, base: `http://${host}` };
  };
  const { web, base } = await start(TOKEN);
  const stranger = await start("x".repeat(64));
  return {
    base,
    stranger: stranger.base,
    async stop() {
      for (const server of [web, stranger.web, api]) {
        server.closeAllConnections();
        server.close();
      }
      await service.close();
      await store.close();
      rmSync(directory, { recursive: true });
    },
  };
}

test("the console serves its pages and nothing else", async () => {
  const { base, stop } = await setup();
  try {
    const page = await fetch(base);
    assert.match(await page.text(), /Torres/);
    assert.match(page.headers.get("content-security-policy")!, /frame-ancestors 'none'/);
    assert.equal(page.headers.get("cache-control"), "no-cache");
    const script = await fetch(`${base}/assets/app-1a2b.js`);
    assert.match(script.headers.get("cache-control")!, /immutable/);
    for (const path of ["/notes.txt", "/%2e%2e/package.json", "/assets", "/metrics"])
      assert.equal((await fetch(base + path)).status, 404, path);
    assert.equal((await fetch(base, { method: "POST" })).status, 405);
    assert.equal((await fetch(`${base}/healthz`)).status, 204);
  } finally {
    await stop();
  }
});

test("only the console's pages reach the service, and never see its token", async () => {
  const { base, stranger, stop } = await setup();
  try {
    const own = { "x-torres-console": "1" };
    assert.equal((await fetch(`${base}/api/v1/usage`)).status, 403, "another site");
    assert.equal((await fetch(`${base}/api/metrics`, { headers: own })).status, 404);
    // A foreign name that points at this address.
    const status = await new Promise((resolve, reject) => {
      const headers = { ...own, host: "evil.example" };
      httpRequest(`${base}/api/v1/usage`, { headers }, (answer) => {
        answer.resume();
        resolve(answer.statusCode);
      })
        .on("error", reject)
        .end();
    });
    assert.equal(status, 421);
    assert.equal((await fetch(`${stranger}/api/v1/usage`, { headers: own })).status, 502);

    const reader = await new Promise<TranslationReader>((resolve) => {
      const opened = new TranslationReader({
        url: `${base}/api/v1/translations`,
        headers: () => own,
        onRows: () => {
          if (opened.row(0).view === "current") resolve(opened);
        },
      });
      const source = "Some private words.";
      const document = { library: "l", path: "private-name.md", lineage: "x", revision: 1 };
      opened.open({ ...document, mode: "progressive", source }, { visible: [0], nearby: [] });
    });
    assert.equal(reader.row(0).text, "一段文字。");
    const answer = await (await fetch(`${base}/api/v1/usage`, { headers: own })).text();
    reader.close();
    assert.doesNotMatch(answer, new RegExp(`private|u1|${TOKEN}`));
    const usage = JSON.parse(answer);
    assert.deepEqual(usage.days, [
      {
        day: new Date().toISOString().slice(0, 10),
        requests: 1,
        lost: 0,
        units: 1,
        usd: 0.002,
        tokensInput: 1000,
        tokensOutput: 200,
      },
    ]);
    assert.equal(usage.recent[0].client, "console");
    assert.equal(usage.recent[0].state, "settled");
    assert.equal(usage.stopped, null);
  } finally {
    await stop();
  }
});

test("a console configuration must be exact and private", () => {
  const example = JSON.parse(readFileSync("console.config.example.json", "utf8"));
  assert.deepEqual(parseConsoleConfig(JSON.stringify(example)), example);
  for (const [change, message] of [
    [{ host: "0.0.0.0" }, /host/],
    [{ service: "http://service.example" }, /service/],
    [{ allowedHosts: [] }, /allowedHosts/],
    [{ allowedHosts: ["*"] }, /allowedHosts/],
    [{ token: TOKEN }, /unknown field/],
  ] as const)
    assert.throws(() => parseConsoleConfig(JSON.stringify({ ...example, ...change })), message);
});
