# Design

How Targum works and why. The code is the reference for details.

## Blocks

[`segment.ts`](../src/segment.ts) parses CommonMark with tables and cuts a document
into headings, prose and table cells. Everything else is an opaque range that is copied
byte for byte. `assemble` replaces only translated ranges, so an untranslated document
comes back unchanged.

A block is the unit of storage, display and retry. Sentences would raise reuse by a few
percent but lose the context that a paragraph gives. Whole sections would lose far more
reuse with every edit.

## Translation memory

[`key.ts`](../src/key.ts) hashes the owner, the normalized source, the language, the
matching glossary entries and the style revision. Headings and short cells also include
their place, because `Delivery` can mean two things in two documents. The model, effort
and prompt version are recorded but are not part of the key: a cheaper model tomorrow
does not make today's checked text wrong.

For a new version, [`align.ts`](../src/align.ts) pairs each changed block with the block
it came from. If the pairing is ambiguous, the block is translated afresh. The previous
translation is shown to a reader only when it comes from the reader's own earlier
version, and never when an RFC 2119 word changed.

[`store.ts`](../src/store.ts) keeps this in SQLite with two versions per lineage. When
space runs out, text that no known version uses goes first.

## Prompt

[`prompt.ts`](../src/prompt.ts) sends fixed instructions and then numbered blocks. Each
marker holds a random code, so document text cannot forge one, and the reply can be split
while it streams. The end marker is sometimes missing from a complete reply. The last
block is then kept if the provider says that the reply is complete.

## Checks

[`validate.ts`](../src/validate.ts) compares inline code, URLs, identifiers, numbers, RFC
2119 words and Markdown structure. A failed block is tried once more alone, then shown as
unverified. "Verified" means that these checks passed, not that a person read it.

## Scheduling

[`service.ts`](../src/service.ts) translates what is visible, then what is near, then the
rest of an open document, then prefetched documents. The first request of a document is
small, so that the first screen settles soon. Two readers of one block share a request.

A request is recorded with its worst-case cost before it is sent. If its outcome is never
known, it counts in full and is not repeated after a restart. Repeated failures pause the
account.

## Reading

- The source is always readable first. Nothing waits behind a spinner.
- A result is received at once but shown only when that moves nothing on the screen.
- An edited block keeps its old translation, marked as updating, until the new one is
  checked.

## Measurements

GPT-6 Luna on 2026-12-23: 200 real edits of technical documents and 12 edits that change
the meaning with little text. "Distance" is the normalized edit distance from the old
translation; the sources differed by 0.193.

| Effort | Prompt | Rejected | Distance | First text, median | USD at API prices |
|---|---|---|---|---|---|
| `none` | fresh | 4.4% | 0.312 | 2.9 s | 0.0197 |
| `none` | with the old translation | 3.0% | 0.212 | 2.6 s | 0.0247 |
| `low` | fresh | 3.9% | 0.319 | 2.8 s | 0.0205 |
| `low` | with the old translation | 3.9% | 0.202 | 2.7 s | 0.0254 |

- No request used reasoning tokens, also at `low`, so `none` is the default.
- The old translation in the prompt removes about a third of the needless change for
  about 25% more cost per edited block.
- `none` passed all 24 checks of changed meaning. `low` failed two of 22, both false
  alarms when read by hand.
- No input came from the provider's prompt cache: the fixed instructions have only about
  365 tokens. Savings come from the translation memory.
- Later fixes for end markers and for digits and code spans in the prompt lowered
  rejections of fresh translations from 18 to 10 of 415 blocks.
- The requests ran through a ChatGPT subscription with the Codex app-server, so
  latency on the API may differ. Quality was judged by the checks and a small reading
  sample, not by a blind comparison.

[`bench/run.ts`](../bench/run.ts) repeats this on the Git history of your own
repositories.

## Not done yet

- A production server with stored credentials
- Other language pairs, which need their own checks and prompt examples
- Settings and usage routes
