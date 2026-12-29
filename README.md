# Torres

Torres translates English Markdown for reading, block by block, with small language
models. The translation streams in while you read, an edited document costs only its
edited blocks, and code, links and numbers are checked before anything is stored.

It is named after Luis de Torres, the interpreter on Columbus's first voyage. The
source stays canonical, and a translation is a derived, disposable view of it.

> **Status: early.** The service, HTTP API and client library work and are tested, but
> no release exists and the API may change. The prompt and checks are made for
> English to Simplified Chinese.

## What it does

- **Streams.** A block shows its draft as it is written, then its checked text.
- **Reads ahead of you.** Clients say what is on and near the screen. That goes
  first; in `lazy` mode nothing else is translated.
- **Translates only what changed.** Each block has its own key. For an edited block
  the model gets the old source, the old translation and the new source, so the
  wording around the edit stays.
- **Copies what must not change.** Code, math, HTML and link targets never go through
  the model as something to rewrite. Inline code, identifiers, numbers and RFC 2119
  words are compared afterwards, and a block that fails is shown as unverified and
  never stored.
- **Keeps a budget.** A request starts only if its worst case fits the daily and
  monthly limits.

It is a service with an HTTP API, not an agent, chat or MCP server.

## Try it

You need Node 24 or later and an OpenAI API key in a private file. This spends money,
at most the `--daily-usd` limit (0.5 by default).

```bash
npm ci
install -m 600 /dev/stdin ~/.config/torres-openai.key   # paste the key, then Ctrl-D
node src/dev.ts --key-file ~/.config/torres-openai.key
```

It prints an address and a token for this run:

```bash
curl -s "$URL/v1/translations" -H "authorization: Bearer $TOKEN" -d '{
  "library": "demo", "path": "hello.md", "lineage": "main", "revision": 1,
  "mode": "progressive", "source": "# Hello\n\nThe worker retries a failed job.",
  "focus": {"reader": "me", "seq": 1, "visible": [0, 1], "nearby": []}
}'
curl -N "$URL/v1/translations/$ID/events?reader=me" -H "authorization: Bearer $TOKEN"
```

## Run it as a service

```bash
node src/serve.ts /etc/torres/config.json      # or: nix run github:dravengarden/torres -- <config>
```

[`config.example.json`](config.example.json) shows every setting; all are required.

- **API key.** `apiKeyFile` names a file that holds only the key and that only the
  service's user can read. It is read once at start, so a new key needs a restart. The
  key never reaches a log, a reply or the configuration.
- **Limits.** `limits` counts money by UTC day and month, using `price` in USD per
  million tokens. Check the prices against your provider's list: a price that is too low
  lets the service spend more than the limit. Set a limit at the provider too.
- **Address.** `host` must be loopback or in `100.64.0.0/10`, which overlay networks use.
- **Database.** It holds the text of translated documents. Files are created for the
  service's user only.
- **Telemetry.** `GET /metrics` has counters, latency and the spent budget for
  Prometheus. With `telemetryEndpoint`, such as `http://127.0.0.1:4318`, each opened
  document, provider request and rejection is also sent as an OTLP log record of the
  service `torres`. Neither has document text, paths or user IDs.
- `GET /healthz` answers 204. It and `/metrics` need no token. SIGTERM stops the service once the
  replies in progress are stored. It gives up on a reply that is silent for 30 seconds.

## HTTP API

| Route | Purpose |
|---|---|
| `POST /v1/translations` | Submit a document; returns its blocks, their source ranges and known results |
| `GET /v1/translations/{id}/events` | Server-sent events: a snapshot, then live results |
| `PUT /v1/translations/{id}/focus` | Replace what this reader has on and near the screen |
| `POST /v1/translations/{id}/retranslate` | Translate chosen blocks again |
| `DELETE /v1/translations/{id}?reader=` | Leave |
| `DELETE /v1/documents?library=` | Erase the owner's documents of a library and their translations |
| `GET /v1/usage` | Limits, cost by day and the newest requests, in numbers only |

Submitting the same document again joins the same translation and pays for nothing
twice.

Erasing also ends the open streams of that library and discards replies in progress. It
answers 204 once the text is gone from the database and its write-ahead log, also when
there was none, and 503 when the request must be repeated. Stop submitting documents of
the library first: a later submission stores it again. Translations that no remaining
document of the owner uses go too. The numbers in `/v1/usage` stay, and so does whatever
the model provider or a copy of the disk keeps.

Without a call, versions and unused translations go 90 days after their last use, and
documents 180 days after they were last opened. A database made before this route existed
can hold older deleted text in free pages: stop the service and run `VACUUM` on it once.

## Who may call

A caller is a program, such as your web application's backend, and proves itself with a
random token. The service keeps only the token's SHA-256, in a private file:

```bash
TOKEN=$(openssl rand -hex 32)      # goes into the caller's own private file
printf %s "$TOKEN" | sha256sum     # goes into clients.json, mode 600
node src/dev.ts --key-file ~/.config/torres-openai.key --clients clients.json
```

```json
[{ "name": "my-app", "tokenSha256": ["<64 hex digits>"], "namesOwners": true }]
```

- With `namesOwners`, the caller signs its own users in and sends the user's ID as
  `x-torres-owner` with every request. Nobody sees or continues another owner's
  documents, and callers do not share owners. Without it, the caller is one owner and may
  not send the header.
- A changed file takes effect at once. To rotate a token, list both hashes, change the
  caller, then remove the old one. A removed token also ends its open streams, within
  15 seconds.
- Requests are plain HTTP. Keep them on loopback or in an encrypted private network, and
  never let a browser hold the token.

Another scheme can replace `clientsFile`: `createHandler` in
[`src/http.ts`](src/http.ts) takes any `authenticate` function.

## Console

A web page to translate a document and watch the budget. It runs as its own program with
its own token, and signs nobody in: see [docs/console.md](docs/console.md).

## Client

`src/client.ts` and `src/viewport.ts` need no UI framework and use only standard web
APIs:

```ts
const reader = new TranslationReader({
    url: "/translate/v1/translations",
    schedule: requestAnimationFrame,
    onRows: (rows) => draw(gate.release(rows, now())),
});
reader.open(submission, focusFor(measure(), viewport()) ?? undefined);
onScroll(() => {
    const focus = focusFor(measure(), viewport());
    if (focus) reader.focus(focus);
});
```

- `TranslationReader` submits, follows events, reconnects, and submits again when the
  service has forgotten the document. `row(index)` says what to show for a block.
- `focusFor` turns measured rows and scroll speed into a focus, or null during a fling.
- `assembleRange` in `src/compose.ts` puts translated units back into a part of the
  source, for readers that render larger blocks.
- `DisplayGate` holds back results that would move text under the reader's eyes.

Show `provisional` text as plain text, never as Markdown: it is unchecked and may stop
inside a link or code span.

## Models

Any model behind the OpenAI Responses API works through
[`src/openai.ts`](src/openai.ts). For another API, implement the one-method `Provider`
in [`src/provider.ts`](src/provider.ts). The [design notes](docs/design.md) have
measurements for GPT-6 Luna: about $0.02 per 200 blocks, without reasoning.

## Develop

```bash
nix develop -c just verify
```

See [CONTRIBUTING.md](CONTRIBUTING.md). Licensed under [MIT](LICENSE).
