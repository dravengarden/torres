// node examples/translate.ts <private-key-file> <database> <file.md> ...
import { readFile, writeFile } from "node:fs/promises";
import { createTorres } from "torres";
import { openaiProvider } from "torres/openai";
import { readApiKey } from "../src/files.ts";

export async function main(args: string[], provider = openaiProvider) {
  const [keyFile, storage, ...files] = args;
  if (!keyFile || !storage || !files.length)
    throw new Error("Expected key file, database and Markdown files");
  const torres = createTorres({
    storage,
    provider: provider({ apiKey: readApiKey(keyFile) }),
    model: "gpt-6-luna",
    effort: "none",
    // Check prices and set your own limits before running.
    price: { input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5 },
    limits: { dailyUsd: 0.5, monthlyUsd: 5 },
    concurrency: 2,
  });
  try {
    const stream = torres.openStream({ library: "example", target: "zh-CN" });
    for (const path of files) {
      const source = await readFile(path, "utf8");
      const job = stream.translate({ path, lineage: "main", revision: Date.now(), source });
      const result = await job.result();
      await writeFile(path + ".zh.md", result.text, { flag: "wx", mode: 0o600 });
      if (!result.complete) console.error(result.kept.length, "blocks kept their source.");
    }
  } finally {
    await torres.close();
  }
}
if (import.meta.main) await main(process.argv.slice(2));
