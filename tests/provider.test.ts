import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { openaiProvider } from "../src/openai.ts";
import { ProviderError } from "../src/provider.ts";
import { type BatchEvent, type BatchUnit, translateBatch } from "../src/translate.ts";

async function serve(listener: RequestListener) {
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    [Symbol.asyncDispose]: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
const style = { targetLang: "zh-CN", notes: "", glossary: [] };
const units: BatchUnit[] = [
  { id: "a", kind: "prose", source: "Run `x` now", path: [] },
  { id: "b", kind: "prose", source: "Wait 5 seconds", path: [] },
  { id: "c", kind: "prose", source: "Stop", path: [] },
];
const run = async (url: string) => {
  const events: BatchEvent[] = [];
  const provider = openaiProvider({ apiKey: "test-key", baseUrl: url });
  for await (const event of translateBatch({ provider, model: "m", effort: "none" }, style, units))
    events.push(event);
  return events;
};

test("a streamed reply settles every unit once and reports usage", async () => {
  let request: Record<string, unknown> = {};
  await using server = await serve((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      request = JSON.parse(body);
      assert.equal(req.headers.authorization, "Bearer test-key");
      const code = /<<(\w+) 1>>/.exec(String(request.input))![1];
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (event: object) => res.write(`data: ${JSON.stringify(event)}\n\n`);
      const reply = `<<${code} 1>>\n现在运行 \`x\`\n<<${code} 2>>\n等待 6 秒\n<<${code} end>>`;
      for (const part of reply.match(/[\s\S]{1,7}/g)!)
        send({ type: "response.output_text.delta", delta: part });
      send({
        type: "response.completed",
        response: {
          usage: {
            input_tokens: 100,
            input_tokens_details: { cached_tokens: 40 },
            output_tokens: 20,
            output_tokens_details: { reasoning_tokens: 0 },
          },
        },
      });
      res.end();
    });
  });
  const events = await run(server.url);
  assert.deepEqual(
    events.filter((event) => event.type !== "delta"),
    [
      { type: "verified", id: "a", translation: "现在运行 `x`" },
      { type: "unverified", id: "b", translation: "等待 6 秒", reason: "numbers: missing 5" },
      {
        type: "usage",
        usage: { input: 100, cachedInput: 40, cacheWrite: 0, output: 20, reasoning: 0 },
      },
      { type: "unverified", id: "c", translation: null, reason: "missing from the reply" },
    ],
  );
  assert.deepEqual(request.reasoning, { effort: "none" });
  assert.equal(request.store, false);
  assert.equal("tools" in request, false);
});

test("only a reply the provider calls complete may lack its end marker", async () => {
  const last = async (type: string) => {
    await using server = await serve((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const code = /<<(\w+) 1>>/.exec(String(JSON.parse(body).input))![1];
        res.writeHead(200, { "content-type": "text/event-stream" });
        const delta = `<<${code} 1>>\n现在运行 \`x\``;
        res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta })}\n\n`);
        res.end(`data: ${JSON.stringify({ type, response: {} })}\n\n`);
      });
    });
    const events = await run(server.url);
    return events.find((event) => event.type !== "delta" && "id" in event && event.id === "a");
  };
  assert.deepEqual(await last("response.completed"), {
    type: "verified",
    id: "a",
    translation: "现在运行 `x`",
  });
  assert.deepEqual(await last("response.incomplete"), {
    type: "unverified",
    id: "a",
    translation: null,
    reason: "the reply was cut off",
  });
});

const status =
  (code: number, error: object, headers = {}): RequestListener =>
  (_req, res) =>
    res.writeHead(code, headers).end(JSON.stringify({ error: { message: "secret", ...error } }));

test("failures are classified, say whether work started and hide provider text", async () => {
  const failure = async (listener: RequestListener) => {
    await using server = await serve(listener);
    return await run(server.url).then(
      () => assert.fail("must fail"),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.doesNotMatch(error.message, /secret/);
        return [error.code, error.started, error.retryAfterMs];
      },
    );
  };
  assert.deepEqual(await failure(status(401, { code: "invalid_api_key" })), [
    "authentication",
    false,
    undefined,
  ]);
  assert.deepEqual(await failure(status(429, { code: "insufficient_quota" })), [
    "quota",
    false,
    undefined,
  ]);
  assert.deepEqual(await failure(status(429, {}, { "retry-after": "2" })), [
    "rate_limited",
    false,
    2000,
  ]);
  assert.deepEqual(await failure(status(503, {})), ["unavailable", true, undefined]);
  assert.deepEqual(
    await failure((_req, res) => res.writeHead(302, { location: "http://127.0.0.1:1/" }).end()),
    ["unavailable", true, undefined],
  );
  assert.deepEqual(
    await failure((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"type":"response.created"}\n\n', () => res.destroy());
    }),
    ["interrupted", true, undefined],
  );
});

test("explicit retention ends at the developer prefix", async () => {
  let body;
  await using server = await serve((req, res) => {
    let json = "";
    req.on("data", (chunk) => (json += chunk));
    req.on("end", () => {
      body = JSON.parse(json);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end('data: {"type":"response.completed","response":{}}\n\n');
    });
  });
  const provider = openaiProvider({ apiKey: "test", baseUrl: server.url });
  for await (const event of provider.stream({
    model: "m",
    effort: "none",
    instructions: "prefix",
    input: "variable",
    maxOutputTokens: 100,
    cachePrefix: "30m",
  }))
    assert.equal(event.type, "done");
  assert.deepEqual(body, {
    model: "m",
    reasoning: { effort: "none" },
    max_output_tokens: 100,
    stream: true,
    store: false,
    prompt_cache_options: { mode: "explicit", ttl: "30m" },
    input: [
      {
        role: "developer",
        content: [
          { type: "input_text", text: "prefix", prompt_cache_breakpoint: { mode: "explicit" } },
        ],
      },
      { role: "user", content: [{ type: "input_text", text: "variable" }] },
    ],
  });
});
