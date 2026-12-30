# Design

How Torres works and why. The code is the reference for details.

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

[`Storage`](../src/storage.ts) is asynchronous. The service uses
[`Store`](../src/store.ts) with the existing SQLite tables and keys.
Two additional tables hold wiki digests by translation key and chosen terms by
owner, library, target and prompts. Saving a translation replaces its provenance
atomically. The digest covers the whole normalized wiki, including overflow.
Only matching wiki source and translation pairs enter the existing glossary key.
Notes and automatic choices stay out of the key.
[`MemoryStore`](../src/memory.ts) keeps the same data until closed and measures size
by its UTF-8 JSON representation. Both keep two versions per lineage. When space runs
out, text that no known version uses goes first.

To test another implementation, import [`storageConformance`](../src/storage-conformance.ts)
in a Node test and call `storageConformance(now => new MyStore(now))`. Each call to
the factory must return a fresh store using the supplied clock. It may return a promise.
The caller owns the store. Await `service.close()` before `store.close()`.

`submit`, `erase` and `usage` return promises. Submissions, verified saves and erasure
run in order so a pending write cannot restore an erased library. Provider calls run
outside that queue. Erasure removes listeners and drops the erased plan from every
shared request. A result is announced only after its save succeeds.

## Prompt

[`prompt.ts`](../src/prompt.ts) sends fixed instructions and then numbered blocks. Each
marker holds a random code, so document text cannot forge one, and the reply can be split
while it streams. The end marker is sometimes missing from a complete reply. The last
block is then kept if the provider says that the reply is complete.

After the first end marker, the SDK and service ignore further text and wait for usage.
More than 256 extra characters or five seconds without completion abort the request.
Verified blocks stay stored and the full reservation counts if usage never arrived.
[Stream prompts](sdk.md#ownership-and-prompts) can change the role and rules while
keeping the marker protocol and checks.

[Wiki parsing](../src/wiki.ts) normalizes line endings, trailing space, section
order and table layout. Sorted terms fill the remaining prefix space in order.
Overflow and matching [chosen terms](../src/terms.ts) precede the numbered input.
For SDK prefixes of at least 1,024 estimated tokens the default provider hint
marks the end of the instructions. One cold request starts first. Its first text
or departure releases the other requests sharing that prefix. Providers can
ignore the hint.

Term selection excludes protected text and folds regular plurals. A word or
adjacent pair qualifies only when it stands alone in at least three missing
blocks. A word that could join the phrase on either side disqualifies that
occurrence. The model sees the most frequent spelling and excerpts of about
120 characters from the first, middle and last qualifying blocks.

The model lists only the terms it selects. A normally completed reply records
omitted and invalid rows as empty choices. These produce no hints. Truncated
replies record no decisions. The scheduler reserves a slot and a ledger attempt
with zero translation blocks. Jobs with the same scope share choices after the
save. Erasure and term writes use the same queue as translation saves.

## Checks

[`validate.ts`](../src/validate.ts) compares inline code, URLs, identifiers, numbers, RFC
2119 words and Markdown structure. A failed block is tried once more alone, then shown as
unverified. "Verified" means that these checks passed, not that a person read it.

For blocks up to 40 characters without protected text or numbers, the SDK and
HTTP service stream drafts but wait for normal completion and a full sequence of
ordered markers before verification. Missing, duplicate or reordered markers
leave these blocks pending. Even with every marker present, a mismatch in code,
links, identifiers or numbers anywhere in the reply can mean the text shifted.
In that case the held blocks retry together, just like missing blocks, within
the usual batch limits. A second incomplete reply leads to individual retries.
The block that failed a check goes straight to an individual retry. Other blocks
can pass as soon as the next marker arrives.

## Scheduling

[`service.ts`](../src/service.ts) translates what is visible, then what is near, then the
rest of an open document, then prefetched documents. The first request of a document is
small, so that the first screen settles soon. Two readers of one block share a request.

Selection claims a batch before any storage read. Each account prepares one batch at
a time, then frees preparation for the next while the provider streams. Focus changes
affect queued work. A retry during reservation invalidates the older generation.

Checking both limits and reserving the worst-case cost is one atomic storage operation.
A request with an unknown outcome counts in full and is never repeated automatically
after a restart. Repeated failures pause the account.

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

- Other language pairs, which need their own checks and prompt examples
- A settings route
