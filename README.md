# Targum

Targum translates English Markdown for reading, block by block, with small language
models. The translation streams in while you read, an edited document costs only its
edited blocks, and code, links and numbers are checked before anything is stored.

A *targum* was an Aramaic rendering spoken beside the Hebrew text, verse by verse,
while the original kept its authority. This works the same way: the source stays
canonical, and a translation is a derived, disposable view of it.

> **Status: early.** The service, HTTP API and client library work and are tested, but
> no release exists and the API may change. The prompt and checks are made for
> English to Simplified Chinese. There is no production server yet:
> [`src/dev.ts`](src/dev.ts) listens on loopback only.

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
install -m 600 /dev/stdin ~/.config/targum-openai.key   # paste the key, then Ctrl-D
node src/dev.ts --key-file ~/.config/targum-openai.key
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

## HTTP API

| Route | Purpose |
|---|---|
| `POST /v1/translations` | Submit a document; returns its blocks, their source ranges and known results |
| `GET /v1/translations/{id}/events` | Server-sent events: a snapshot, then live results |
| `PUT /v1/translations/{id}/focus` | Replace what this reader has on and near the screen |
| `POST /v1/translations/{id}/retranslate` | Translate chosen blocks again |
| `DELETE /v1/translations/{id}?reader=` | Leave |

Submitting the same document again joins the same translation and pays for nothing
twice. `createHandler` in [`src/http.ts`](src/http.ts) takes an `authenticate`
function; how callers prove who they are is up to the host.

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
