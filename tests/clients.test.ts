import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { clientsFile, parseClients } from "../src/clients.ts";
import { createHandler } from "../src/http.ts";
import { type Profile, TranslationService } from "../src/service.ts";
import { Store } from "../src/store.ts";

const OLD = "a".repeat(64);
const NEW = "b".repeat(64);
const sha256 = (token: string) => createHash("sha256").update(token).digest("hex");
const app = (...tokens: string[]) => [
  { name: "app", tokenSha256: tokens.map(sha256), namesOwners: true },
];
const request = (token: string, owner?: string) => ({
  headers: {
    authorization: `Bearer ${token}`,
    ...(owner === undefined ? {} : { "x-torres-owner": owner }),
  },
});

function files() {
  const directory = mkdtempSync(join(tmpdir(), "torres-"));
  const path = join(directory, "clients.json");
  return {
    path,
    write(content: unknown) {
      const next = `${path}.next`;
      writeFileSync(next, typeof content === "string" ? content : JSON.stringify(content), {
        mode: 0o600,
      });
      renameSync(next, path);
    },
    remove: () => rmSync(directory, { recursive: true }),
  };
}

test("a client acts for the owners it names, apart from other clients", () => {
  const { path, write, remove } = files();
  try {
    write([...app(OLD), { name: "script", tokenSha256: [sha256(NEW)] }]);
    const ownerOf = clientsFile(path);
    assert.equal(ownerOf(request(OLD, "user-1")), "app/user-1");
    assert.equal(ownerOf(request(NEW)), "script");
    assert.equal(ownerOf(request(NEW, "user-1")), null, "may not name owners");
    assert.equal(ownerOf(request(OLD)), null, "must name one");
    assert.equal(ownerOf(request(OLD, "user-1, user-2")), null, "a repeated header");
    assert.equal(ownerOf(request("c".repeat(64), "user-1")), null);
    assert.equal(ownerOf(request(sha256(OLD), "user-1")), null, "the hash is no token");
    assert.equal(ownerOf({ headers: {} }), null);
  } finally {
    remove();
  }
});

test("tokens rotate without a restart, and an unusable file admits nobody", () => {
  const { path, write, remove } = files();
  const reports: string[] = [];
  try {
    write(app(OLD));
    const ownerOf = clientsFile(path, (message) => reports.push(message));
    const admitted = () => [OLD, NEW].map((token) => ownerOf(request(token, "u")) !== null);
    assert.deepEqual(admitted(), [true, false]);
    write(app(OLD, NEW));
    assert.deepEqual(admitted(), [true, true]);
    write(app(NEW));
    assert.deepEqual(admitted(), [false, true]);

    chmodSync(path, 0o640);
    assert.deepEqual(admitted(), [false, false], "readable by the group");
    assert.equal(reports.length, 1, "reported once");
    chmodSync(path, 0o600);
    assert.deepEqual(admitted(), [false, true], "recovers");
    write(`{"${NEW}`);
    assert.deepEqual(admitted(), [false, false]);
    write(app(NEW));
    assert.deepEqual(admitted(), [false, true]);
    renameSync(path, `${path}.real`);
    assert.deepEqual(admitted(), [false, false], "missing");
    symlinkSync(`${path}.real`, path);
    assert.deepEqual(admitted(), [false, false], "a link");
    assert.ok(reports.every((message) => !message.includes(NEW)));
  } finally {
    remove();
  }
});

test("a clients file must be exact", () => {
  const hash = sha256(OLD);
  for (const bad of [
    {},
    [null],
    [{ name: "app" }],
    [{ name: "app/x", tokenSha256: [hash] }],
    [{ name: "app", tokenSha256: [] }],
    [{ name: "app", tokenSha256: [OLD.toUpperCase()] }],
    [{ name: "app", tokenSha256: [hash, hash] }],
    [{ name: "app", tokenSha256: [hash], namesOwners: "yes" }],
    [{ name: "app", tokenSha256: [hash], nameOwners: true }],
    [...app(OLD), ...app(NEW)],
    [...app(OLD), { name: "other", tokenSha256: [hash] }],
  ])
    assert.throws(() => parseClients(JSON.stringify(bad)), JSON.stringify(bad));
});

test("a removed token ends its open streams and requests", async () => {
  const { path, write, remove } = files();
  write(app(OLD));
  const profile: Profile = {
    account: "test",
    provider: {
      id: "none",
      enforcesOutputCap: true,
      // oxlint-disable-next-line require-yield
      async *stream() {
        throw new Error("nothing is translated here");
      },
    },
    model: "m",
    effort: "none",
    price: { input: 1, cachedInput: 1, cacheWrite: 1, output: 1 },
    limits: { dailyUsd: 1, monthlyUsd: 1 },
    concurrency: 1,
    targetLang: "zh-CN",
    notes: "",
    glossary: [],
    styleRevision: 1,
  };
  const store = new Store(":memory:");
  const service = new TranslationService(store);
  const ownerOf = clientsFile(path);
  let broken = false;
  const server = createServer(
    createHandler({
      service,
      authenticate: (incoming) => {
        if (broken) throw new Error("cannot check");
        const owner = ownerOf(incoming);
        return owner === null ? null : { owner, profile };
      },
      beatMs: 10,
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/translations`;
  const { headers } = request(OLD, "user-1");
  try {
    const document = { library: "l", path: "p", lineage: "m", revision: 1, mode: "lazy" };
    const created = await fetch(base, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...document, source: "Hello there." }),
    });
    const { id } = (await created.json()) as { id: string };
    const events = (owner: string) =>
      fetch(`${base}/${id}/events?reader=r`, { headers: request(OLD, owner).headers });
    assert.equal((await events("user-2")).status, 404, "another owner");
    const stream = await events("user-1");
    assert.equal(stream.status, 200);
    const reader = stream.body!.getReader();
    for (let beats = 0; beats < 3; beats++) assert.equal((await reader.read()).done, false);
    write(app(NEW));
    await assert.rejects(async () => {
      while (!(await reader.read()).done);
    });
    assert.equal((await events("user-1")).status, 401);

    write(app(OLD));
    const slow = await events("user-1");
    let finish: () => void;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"units":'));
        finish = () => {
          controller.enqueue(new TextEncoder().encode("[]}"));
          controller.close();
        };
      },
    });
    const late = fetch(`${base}/${id}/retranslate`, {
      method: "POST",
      headers,
      body,
      duplex: "half",
    } as RequestInit);
    await new Promise((resolve) => setTimeout(resolve, 30));
    broken = true;
    await assert.rejects(slow.text(), "a failing check ends the stream, not the process");
    broken = false;
    write(app(NEW));
    finish!();
    assert.equal((await late).status, 401, "access ended while the body arrived");
  } finally {
    server.closeAllConnections();
    server.close();
    await service.close();
    await store.close();
    remove();
  }
});
