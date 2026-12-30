# Torres

Torres translates English Markdown into Simplified Chinese for reading.
Use the [Node SDK](docs/sdk.md) in your program or run the [HTTP service](docs/service.md).
Small language models translate one batch of blocks at a time. You can read as the
translation arrives. A new version costs only the blocks that changed.

[Website and live demonstration](https://dravengarden.github.io/torres/) ·
[Node SDK](docs/sdk.md) · [HTTP service](docs/service.md) · [HTTP API](docs/http-api.md) · [Design](docs/design.md)

<a href="https://dravengarden.github.io/torres/">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="site/public/demo-dark.png">
    <img src="site/public/demo-light.png" alt="A Markdown document beside its Chinese translation. One limit was raised from 30 to 60 seconds: one block was sent to the model and six were reused.">
  </picture>
</a>

> **Status: early.** The Node SDK, service and browser client work and are tested, but
> no release exists and the API may change. The prompt and checks are made for
> English to Simplified Chinese.

## What it does

- **Translates only what changed.** Each block has its own key, and rewrapping a
  paragraph costs nothing. For an edited block the model also gets the old source and the
  old translation, so most of the wording around the edit stays.
- **Checks before it stores.** Code blocks, math and HTML blocks are copied, never
  rewritten. Inline code, links, numbers and words such as MUST are compared with the
  source. A block that fails twice is shown as unverified and never stored. The checks
  do not judge the wording, so the English stays the reference.
- **Reads ahead of you.** Clients say what is on and near the screen, and that goes
  first. In `lazy` mode nothing else is translated.
- **Keeps a budget.** A request starts only if its worst case fits the daily and monthly
  limits. 200 blocks cost [about $0.02](docs/design.md#measurements) with GPT-6 Luna.

## Try it

You need Node 24 or later.

```bash
git clone https://github.com/dravengarden/torres && cd torres
npm ci
```

### Node SDK

[Translate files directly](docs/sdk.md) with SQLite and a provider. The
[runnable example](examples/translate.ts) uses a private OpenAI key file and spends
money. Check the prices and limits before running it.

```bash
node examples/translate.ts ./key ./translations.db guide.md
```

### Project wiki

Give the SDK a [wiki.md](docs/sdk.md#wiki-and-prompt-cache) for terminology and style.
Before translating new Markdown, use the [torres-wiki skill](skills/torres-wiki/SKILL.md)
or run `node src/wiki-cli.ts candidates guide.md notes.md`. The
[CLI](docs/sdk.md#maintain-wikimd) also checks the wiki, shows stored translations
and estimates the cost of a change offline.

### HTTP service and console

```bash
npm ci --prefix web && npm run build --prefix web
```

**Without a key**, look at the [console](docs/console.md) with an invented translation. It
costs nothing:

```bash
node tests/demo.ts      # http://127.0.0.1:8798
```

**With an OpenAI API key** in a private file, start a local service. This spends money, at
most the `--daily-usd` limit (0.5 by default):

```bash
install -m 600 /dev/stdin ~/.config/torres-openai.key   # paste the key, Enter, Ctrl-D
node src/dev.ts --key-file ~/.config/torres-openai.key
```

It prints an address and a token for this run. In another terminal, submit a document and
follow its translation:

```bash
URL=http://127.0.0.1:8799 TOKEN=...      # as printed
ID=$(curl -s "$URL/v1/translations" -H "authorization: Bearer $TOKEN" -d '{
  "library": "demo", "path": "hello.md", "lineage": "main", "revision": 1,
  "mode": "progressive", "source": "# Hello\n\nThe worker retries a failed job.",
  "focus": {"reader": "me", "seq": 1, "visible": [0, 1], "nearby": []}
}' | jq -r .id)
curl -N "$URL/v1/translations/$ID/events?reader=me" -H "authorization: Bearer $TOKEN"
```

## Use the HTTP service in your application

1. [Run Torres as a service](docs/service.md) with your limits and prices.
2. Give your application's backend a token. See [who may call](#who-may-call).
3. Show the translation with the [browser client](docs/client.md), which needs no UI
   framework, or call the [HTTP API](docs/http-api.md) yourself.

### Who may call

A caller is a program that proves itself with a random token, of which Torres keeps only
the SHA-256. Requests are plain HTTP: keep them on loopback or in an encrypted private
network, and never let a browser hold the token.
[How to add a caller](docs/service.md#who-may-call)

## Documentation

| Page | For |
|---|---|
| [Node SDK](docs/sdk.md) | Streams, jobs, reuse and storage in your process |
| [Run Torres as a service](docs/service.md) | Settings, limits, callers, telemetry, other models |
| [HTTP API](docs/http-api.md) | Routes, erasing documents, how long text is kept |
| [Browser client](docs/client.md) | Showing a translation that is still arriving |
| [Console](docs/console.md) | The web page to translate a document and watch the budget |
| [Design](docs/design.md) | How it works, why, and the measurements |

## Develop

```bash
nix develop -c just verify
```

See [CONTRIBUTING.md](CONTRIBUTING.md), and [SECURITY.md](SECURITY.md) to report a
vulnerability.

Torres is named after Luis de Torres, the interpreter on Columbus's first voyage.
Licensed under [MIT](LICENSE).
