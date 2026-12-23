// The production server: node src/serve.ts <config.json>
// See config.example.json. SIGTERM stops it once running requests are stored.
import { readFileSync } from "node:fs";
import { parseConfig } from "./config.ts";
import { readApiKey } from "./files.ts";
import { openaiProvider } from "./openai.ts";
import { startServer } from "./server.ts";

// The database holds document text.
process.umask(0o077);
try {
  const file = process.argv[2];
  if (!file || process.argv.length > 3) throw new Error("usage: torres <config.json>");
  const config = parseConfig(readFileSync(file, "utf8"));
  const provider = openaiProvider({ apiKey: readApiKey(config.apiKeyFile) });
  const { port, close } = await startServer(config, provider);
  let stopping = false;
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      void close().then(() => process.exit(0));
    });
  const { dailyUsd, monthlyUsd } = config.limits;
  console.log(
    `Torres listens on ${config.host} port ${port}, model ${config.model}, ` +
      `at most $${dailyUsd} a day and $${monthlyUsd} a month`,
  );
} catch (error) {
  console.error(`Torres cannot start: ${error instanceof Error ? error.message : "unknown"}`);
  process.exit(1);
}
