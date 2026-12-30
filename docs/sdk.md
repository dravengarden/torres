# Translate Markdown in Node

The SDK runs in your process. Each call to `createTorres` creates one translation
service. Its streams share the provider, storage, concurrency and spending limits.
A stream groups files by library, language and prompts. It keeps no conversation.

## Run the example

Use Node 24 with TypeScript support and run `npm ci` in this checkout. The package is
private and unpublished. The examples use its package exports from inside the checkout.

[The example](../examples/translate.ts) **spends money**. Check the model, prices in
USD per million tokens and daily and monthly limits in the example before running it.
Use a private regular file (mode 600) containing one API key. Keep the database private
too. It contains source and translated text.

```bash
node examples/translate.ts ./key ./translations.db guide.md notes.md
```

This creates `guide.md.zh.md` and `notes.md.zh.md`. It refuses to overwrite an existing
output. The example reports how many blocks kept their source when a file is incomplete.

## Open a stream

```ts
import { createTorres } from "torres";
import { openaiProvider } from "torres/openai";
import { readFile } from "node:fs/promises";

const torres = createTorres({
  storage: "./translations.db",
  provider: openaiProvider({ apiKey: (await readFile("./key", "utf8")).trim() }),
  model: "gpt-6-luna",
  effort: "none",
  price: { input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5 },
  limits: { dailyUsd: 0.5, monthlyUsd: 5 },
  concurrency: 2,
});
try {
  const stream = torres.openStream({ library: "manual", target: "zh-CN" });
  const file = {
    path: "guide.md", lineage: "main", revision: 1,
    source: await readFile("guide.md", "utf8"),
  };
  const cached = await stream.lookup(file);
  const result = cached.complete ? cached : await stream.translate(file).result();
  // result.text is the assembled Markdown, including unchanged ranges.
} finally {
  await torres.close();
}
```

A storage path opens SQLite. Passing a [Storage](../src/storage.ts) instance instead,
such as `new MemoryStore()` from `torres/memory`, leaves its lifetime to the caller.
Close Torres before closing your store. Test a new implementation with
`storageConformance` from `torres/storage-conformance` in a Node test.
[Storage details](design.md#translation-memory)

Choose a stable path and lineage for each line of edits. Increase the integer revision
when the file changes. The SDK takes the whole file, up to 4 MiB. `lookup` reads stored
translations without submitting work. Its missing blocks have reason `missing`.

## Follow a job

`translate` immediately returns a job. Iteration is optional. To display events, start
with a snapshot and apply subsequent events in revision order.

```ts
const job = stream.translate({ ...file, format: "markdown", mode: "progressive" });
job.focus({ visible: [2], nearby: [1, 3] });
for await (const event of job) {
  if (event.type === "snapshot") {
    // Replace the entire view with event.plan and event.units.
  } else {
    // Apply the unit, delta, degraded or idle event.
  }
}
const result = await job.result();
```

Each iterator gets its own snapshot, including block ranges as UTF-16 offsets and
current drafts. When more than 64 events queue up, a fresh snapshot replaces the
backlog. A new iterator after completion sees the final snapshot. Leaving a loop
unsubscribes that iterator. Call `job.cancel()` to withdraw the job's interest. Other
jobs continue and paid requests can still save their results.

- `progressive` (default) translates focused blocks first and finishes the file.
- `lazy` follows the latest visible and nearby indexes. An incomplete idle event means
  it is waiting for more focus. Calling `result()` asks for the rest of the file.
- `prefetch` works in the background and leaves a slot for readers when possible.

`result()` resolves with `text`, `complete`, `kept` and `reason`. Only verified blocks
replace their source. Each entry of `kept` has an index, source range and reason.
Failed checks and provider failures can leave blocks untranslated. An account pause
(`budget`, `authentication`, `quota` or `unavailable`) returns a partial file immediately
with the pause reason. After addressing the cause, call `job.retranslate()` and await
`job.result()` again. This retries unfinished blocks after a pause and otherwise
requests the whole file again. Pass indexes to retry specific blocks, e.g.
`job.retranslate([2])`. Already translating blocks continue.

Invalid options throw `TorresError` with code `input` before work starts. Pending jobs
reject with `cancelled`, `closed`, `erased` or `storage` on cancellation, shutdown,
erasure or a storage failure. `close()` waits for paid work. `usage()` reports account
totals and recent requests. A request with unknown cost counts in full.

## Ownership and prompts

`owner` defaults to `"default"`. Different owners have separate translations.
`await torres.erase(library)` erases the default owner's library. Pass the same
explicit owner as the second argument for a named owner. Retry on `false` when
SQLite could not finish erasing. Other libraries can retain shared translations.
Spending records remain.

`openStream` accepts `prompts: { system, translation, revision }`. The optional
`system` replaces the role sentence and `translation` replaces the rules. The SDK
keeps the marker protocol, input and output formats, and validation. The prefix is
fixed for the stream. Custom wording changes the storage key. Supply a stable string
or integer `revision` to reuse translations across wording edits, and change it when
the old wording would produce unsuitable translations. Default prompts keep the
existing keys.

## Wiki and prompt cache

```ts
const stream = torres.openStream({
  library: "manual",
  target: "zh-CN",
  wiki: await readFile("wiki.md", "utf8"),
  promptCache: "30m",
});
```

Both `wiki` and `promptCache` are optional. Add new terms to the wiki before
translating. A stream keeps the wiki it opened with. Open a new stream to use
an edit. Both front matter fields are required and the target must match.
Each of the four sections may occur once, in any order.

````markdown
---
torres-wiki: 1
target: zh-CN
---
## Background
A gardening guide.
## Terms
| Source | Translation | Note |
|---|---|---|
| branch | 树枝 | noun |
| GardenKit | keep | |
## Style
Use short sentences.
## Examples
Prune a branch → 修剪树枝
````

In the wiki, use `keep` to copy a term unchanged. Use three columns, even for an empty note.
Escape a literal pipe as `\|` in a cell. Fenced examples can contain headings.
A malformed wiki raises an input error with the line number. The wiki has room for
4,000 estimated tokens in the prefix. Extra terms travel only with matching blocks.
The other sections must fit. Changing a translation affects only matching blocks.
Use `retranslate()` to apply new style or examples to existing translations.

`promptCache` defaults to `"30m"`. Set it to `"off"` to skip the explicit provider
cache hint and cold start sequencing. `"12h"` is untested and rejected. Provider
caching is independent of the local translation memory.

## Maintain wiki.md

Use the [agent skill](../skills/torres-wiki/SKILL.md) before translating new files.
Run the package bin `torres-wiki` or use Node directly. Each command accepts
`--help` and `--json`. Keep output private. It can include document text.

```bash
node src/wiki-cli.ts candidates --wiki wiki.md guide.md notes.md
node src/wiki-cli.ts uses --db translations.db --library manual --target zh-CN branch guide.md
node src/wiki-cli.ts check --target zh-CN --wiki wiki.md guide.md notes.md
node src/wiki-cli.ts preview --target zh-CN --before old.md --after wiki.md guide.md notes.md
```

Candidates fold common English plurals and require two distinct blocks.
Check reports the first syntax error or conflict with exit 1. Overflow terms
and unused entries are warnings. Uses looks up stored versions by SDK path,
source and kind, preferring the same position. Supply a closed SQLite file
without pending WAL changes. Both database commands default to owner
`default` and all libraries. Narrow with `--owner` and `--library`.

Preview compares default SDK keys, assuming the old translations exist.
With `--db`, it counts only old hits that miss under the new key. Library
filters old references. New keys can be reused across libraries. Estimates
count one cold request per distinct replacement key with output as long as
the source, excluding retries. USD stays unknown unless you give both
`--input-usd` and `--output-usd` per million tokens. Use the highest applicable
input rate including cache writes. The sample charges all input at this rate.

Only adding both `--key-file` (private, mode 600) and `--max-usd` with prices
enables **paid** OpenAI requests. The SDK compares one changed block (or the
first for a style edit) with both wikis in memory using gpt-6-luna, effort
`none`, and a shared budget for this invocation. The block and its context
are sent to the provider. Offline commands never need a key.

## Scope

The tested language pair is English to Simplified Chinese. Only Markdown is accepted.
There is no plain-text mode, pinning, browser storage or
gateway in this SDK. These options are rejected. For browser clients, use the
[HTTP service](service.md) through your backend.
