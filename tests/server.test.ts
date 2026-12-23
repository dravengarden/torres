import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type Config, parseConfig } from "../src/config.ts";
import { type Provider, ProviderError } from "../src/provider.ts";
import { startServer } from "../src/server.ts";

const TOKEN = "t".repeat(64);
const EXAMPLE = JSON.parse(readFileSync("config.example.json", "utf8")) as Config;

function setup() {
  const directory = mkdtempSync(join(tmpdir(), "torres-"));
  const secret = (name: string, content: string) => {
    writeFileSync(join(directory, name), content, { mode: 0o600 });
    return join(directory, name);
  };
  const tokenSha256 = [createHash("sha256").update(TOKEN).digest("hex")];
  const config: Config = {
    ...EXAMPLE,
    database: join(directory, "torres.db"),
    clientsFile: secret("clients.json", JSON.stringify([{ name: "app", tokenSha256 }])),
    apiKeyFile: secret("api.key", "sk-not-a-real-key\n"),
  };
  return { directory, config, remove: () => rmSync(directory, { recursive: true }) };
}

async function freePort() {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as { port: number };
  probe.close();
  await once(probe, "close");
  return port;
}

test("the example configuration is valid, and nothing is assumed or ignored", () => {
  assert.deepEqual(parseConfig(JSON.stringify(EXAMPLE)), EXAMPLE);
  const { limits: _, ...unlimited } = EXAMPLE;
  assert.throws(() => parseConfig(JSON.stringify(unlimited)), /needs limits/);
  assert.throws(() => parseConfig("sk-not-a-real-key"), {
    message: "the configuration is not JSON",
  });
  const refused: [Record<string, unknown>, RegExp][] = [
    [{ host: "0.0.0.0" }, /host/],
    [{ host: "192.168.1.2" }, /host/],
    [{ host: "::" }, /host/],
    [{ host: "localhost" }, /host/],
    [{ port: 0 }, /port/],
    [{ database: "torres.db" }, /absolute/],
    [{ limits: { dailyUsd: 1 } }, /monthlyUsd/],
    [{ limits: { dailyUsd: 0, monthlyUsd: 1 } }, /positive/],
    [{ limits: { dailyUsd: "1", monthlyUsd: 1 } }, /positive/],
    [{ price: { ...EXAMPLE.price, output: 0 } }, /positive/],
    [{ apiKey: "sk-secret" }, /unknown field/],
    [{ targetLang: "fr" }, /targetLang/],
    [{ telemetryEndpoint: "http://collector.example:4318" }, /telemetryEndpoint/],
    [{ telemetryEndpoint: "http://127.0.0.1:4318/v1/logs" }, /telemetryEndpoint/],
  ];
  for (const [change, message] of refused)
    assert.throws(() => parseConfig(JSON.stringify({ ...EXAMPLE, ...change })), message);
  for (const host of ["127.0.0.1", "::1", "100.64.0.4"])
    assert.equal(parseConfig(JSON.stringify({ ...EXAMPLE, host })).host, host);
});

test("the server translates for its clients and says when it stops", async () => {
  const { config, remove } = setup();
  const provider: Provider = {
    id: "fake",
    enforcesOutputCap: true,
    // oxlint-disable-next-line require-yield
    async *stream() {
      throw new ProviderError("quota", "HTTP 429 insufficient_quota", false);
    },
  };
  const logs: string[] = [];
  const port = await freePort();
  const server = await startServer({ ...config, port }, provider, (line) => logs.push(line));
  try {
    const base = `http://127.0.0.1:${port}`;
    assert.equal((await fetch(`${base}/healthz`)).status, 204);
    const submit = (token: string) =>
      fetch(`${base}/v1/translations`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          library: "l",
          path: "p",
          lineage: "m",
          revision: 1,
          mode: "progressive",
          source: "Private words here.",
          focus: { reader: "r", seq: 1, visible: [0], nearby: [] },
        }),
      });
    assert.equal((await submit("x".repeat(64))).status, 401);
    assert.equal((await submit(TOKEN)).status, 200);
    for (let i = 0; i < 100 && !logs.length; i++) await new Promise((done) => setTimeout(done, 5));
    assert.deepEqual(logs, ["Translation stopped: quota"]);
    const metrics = await (await fetch(`${base}/metrics`)).text();
    assert.match(metrics, /^torres_requests_total\{model="gpt-6-luna",outcome="quota"\} 1$/m);
    assert.match(metrics, /^torres_stopped\{reason="quota"\} 1$/m);
    assert.match(metrics, /^torres_cost_usd_total\{model="gpt-6-luna"\} 0$/m);
    await assert.rejects(startServer({ ...config, port }, provider), /EADDRINUSE/);
  } finally {
    await server.close();
    remove();
  }
});

test("the program starts with private files, keeps its key to itself and stops on SIGTERM", async () => {
  const { directory, config, remove } = setup();
  const file = join(directory, "config.json");
  writeFileSync(file, JSON.stringify({ ...config, port: await freePort() }));
  const run = () => {
    const child = spawn(process.execPath, ["src/serve.ts", file]);
    let output = "";
    const started = new Promise<void>((resolve) => {
      for (const stream of [child.stdout, child.stderr])
        stream.on("data", (chunk) => {
          output += String(chunk);
          resolve();
        });
    });
    return { child, started, output: () => output, exited: once(child, "close") };
  };
  try {
    const good = run();
    await good.started;
    assert.match(good.output(), /^Torres listens on 127\.0\.0\.1 port \d+, .* \$0\.5 a day/);
    assert.equal(statSync(config.database).mode & 0o077, 0, "the database is private");
    good.child.kill("SIGTERM");
    assert.deepEqual((await good.exited)[0], 0);
    assert.ok(!good.output().includes("sk-not"));

    chmodSync(config.apiKeyFile, 0o644);
    const open = run();
    assert.deepEqual((await open.exited)[0], 1);
    assert.match(open.output(), /cannot start: not a private regular file/);
  } finally {
    remove();
  }
});
