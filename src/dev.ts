// A local instance for trying the service:
//   node src/dev.ts --key-file <path> [--port 8799] [--db :memory:] [--daily-usd 0.5]
// It listens on loopback only and prints a token that is valid for this run.
// Production credentials are deliberately not implemented here.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { parseArgs } from "node:util";
import { createHandler } from "./http.ts";
import { openaiProvider } from "./openai.ts";
import { type Profile, TranslationService } from "./service.ts";
import { Store } from "./store.ts";

const { values } = parseArgs({
  options: {
    "key-file": { type: "string" },
    port: { type: "string", default: "8799" },
    db: { type: "string", default: ":memory:" },
    "daily-usd": { type: "string", default: "0.5" },
  },
});
const keyFile = values["key-file"];
if (!keyFile) throw new Error("Pass --key-file");
if (statSync(keyFile).mode & 0o077) throw new Error("The key file must be private (chmod 600)");
const dailyUsd = Number(values["daily-usd"]);
if (!(dailyUsd > 0)) throw new Error("--daily-usd must be positive");

const profile: Profile = {
  account: "dev",
  provider: openaiProvider({ apiKey: readFileSync(keyFile, "utf8").trim() }),
  model: "gpt-6-luna",
  effort: "none",
  price: { input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5 },
  limits: { dailyUsd, monthlyUsd: dailyUsd * 10 },
  concurrency: 4,
  targetLang: "zh-CN",
  notes: "",
  glossary: [],
  styleRevision: 1,
};
const store = new Store(values.db);
const service = new TranslationService(store);
const token = randomBytes(24).toString("base64url");
const expected = Buffer.from(`Bearer ${token}`);
const server = createServer(
  createHandler({
    service,
    authenticate: (request) => {
      const given = Buffer.from(request.headers.authorization ?? "");
      return given.length === expected.length && timingSafeEqual(given, expected)
        ? { owner: "dev", profile }
        : null;
    },
  }),
);
server.listen(Number(values.port), "127.0.0.1", () =>
  console.log(`http://127.0.0.1:${values.port}  token ${token}`),
);
process.once("SIGINT", () => {
  server.close();
  server.closeAllConnections();
  void service.close().then(() => store.close());
});
