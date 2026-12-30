import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { clientsFile } from "./clients.ts";
import type { Config } from "./config.ts";
import { createHandler } from "./http.ts";
import type { Provider } from "./provider.ts";
import { TranslationService } from "./service.ts";
import { Store } from "./store.ts";
import { Telemetry } from "./telemetry.ts";

const COLLECT_EVERY_MS = 60 * 60_000;

/** Runs the service until `close`, which lets paid requests finish and be stored. */
export async function startServer(
  config: Omit<Config, "apiKeyFile">,
  provider: Provider,
  log: (message: string) => void = console.log,
) {
  const store = new Store(config.database);
  const telemetry = new Telemetry(config.telemetryEndpoint);
  const service = new TranslationService(store, Date.now, (seen) => {
    telemetry.observe(seen);
    if (seen.type === "degraded")
      log(seen.reason ? `Translation stopped: ${seen.reason}` : "Translation resumed");
  });
  const ownerOf = clientsFile(config.clientsFile, log);
  const profile = {
    account: provider.id,
    provider,
    model: config.model,
    effort: config.effort,
    price: config.price,
    limits: config.limits,
    concurrency: config.concurrency,
    targetLang: config.targetLang,
    notes: "",
    glossary: [],
    styleRevision: 1,
  };
  const handle = createHandler({
    service,
    authenticate: (request) => {
      const owner = ownerOf(request);
      return owner === null ? null : { owner, profile };
    },
  });
  const metrics = async () =>
    telemetry.metrics({
      ...(await store.spent(profile.account)),
      dailyLimitUsd: config.limits.dailyUsd,
      monthlyLimitUsd: config.limits.monthlyUsd,
      databaseBytes: await store.sizeBytes(),
      ...service.load(),
    });
  const server = createServer((request, response) => {
    if (request.method === "GET" && request.url === "/healthz") response.writeHead(204).end();
    else if (request.method === "GET" && request.url === "/metrics")
      void metrics().then(
        (body) =>
          response
            .writeHead(200, {
              "content-type": "text/plain; version=0.0.4; charset=utf-8",
            })
            .end(body),
        () => response.writeHead(500).end(),
      );
    else handle(request, response);
  });
  const collect = async () => {
    try {
      const fits = await store.collect(config.maxDatabaseMb * 1024 * 1024, service.busyDocuments());
      if (!fits) log("The database is above maxDatabaseMb with documents that are in use");
    } catch (error) {
      log(`Eviction failed: ${error instanceof Error ? error.message : "unknown"}`);
    }
  };
  const collector = setInterval(collect, COLLECT_EVERY_MS);
  const close = async () => {
    clearInterval(collector);
    server.close();
    server.closeAllConnections();
    await service.close();
    await telemetry.close();
    await store.close();
  };
  try {
    await collect();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(config.port, config.host, resolve);
    });
  } catch (error) {
    await close();
    throw error;
  }
  return { port: (server.address() as AddressInfo).port, close };
}
