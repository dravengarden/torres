// The console with an invented translation, for work on its pages. It needs no key and
// costs nothing. Build the pages first:
//   node tests/demo.ts [port] [allowed host]
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createConsole } from "../src/console.ts";
import { createHandler } from "../src/http.ts";
import type { Provider } from "../src/provider.ts";
import { type Profile, TranslationService } from "../src/service.ts";
import { Store } from "../src/store.ts";

const port = Number(process.argv[2] ?? 8798);
const provider: Provider = {
  id: "demo",
  enforcesOutputCap: true,
  async *stream({ input }) {
    const code = /<<(\w+) 1>>/.exec(input)![1]!;
    const blocks = new RegExp(`<<${code} (\\d+)>>\\n([\\s\\S]*?)(?=\\n<<${code} |$)`, "g");
    let output = 0;
    await sleep(500);
    for (const [, index, source] of input.matchAll(blocks)) {
      yield { type: "delta", text: `<<${code} ${index}>>\n译文：` };
      // One block of the sample fails its check: the number is gone.
      for (const text of source!.replace("30 seconds", "half a minute").split(/(?<= )/)) {
        await sleep(25);
        output++;
        yield { type: "delta", text };
      }
      yield { type: "delta", text: "\n" };
    }
    yield { type: "delta", text: `<<${code} end>>` };
    const tokens = { input: input.length >> 2, cachedInput: 0, cacheWrite: 0, reasoning: 0 };
    yield { type: "done", truncated: false, usage: { ...tokens, output } };
  },
};
const profile: Profile = {
  account: "demo",
  provider,
  model: "invented",
  effort: "none",
  price: { input: 10, cachedInput: 1, cacheWrite: 10, output: 50 },
  limits: { dailyUsd: 1, monthlyUsd: 5 },
  concurrency: 4,
  targetLang: "zh-CN",
  notes: "",
  glossary: [],
  styleRevision: 1,
};
const token = randomBytes(32).toString("hex");
const api = createServer(
  createHandler({
    service: new TranslationService(new Store(":memory:")),
    authenticate: ({ headers }) =>
      headers.authorization === `Bearer ${token}` ? { owner: "console", profile } : null,
  }),
);
api.listen(0, "127.0.0.1", () => {
  const service = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  const allowedHosts = [`127.0.0.1:${port}`, ...process.argv.slice(3)];
  const pages = join(import.meta.dirname, "../web/dist");
  createServer(createConsole({ service, allowedHosts }, token, pages)).listen(
    port,
    "127.0.0.1",
    () => console.log(`http://127.0.0.1:${port}`),
  );
});
