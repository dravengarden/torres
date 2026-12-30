import assert from "node:assert/strict";
import { test } from "node:test";
import type { Storage } from "./storage.ts";

const version = (revision: number, lineage = "main") => ({
  revision,
  lineage,
  digest: String(revision),
  units: [{ key: String(revision), kind: "prose", source: "sample" }],
});

/** Register the same contract for any fresh store with an injectable clock. */
export function storageConformance(factory: (now: () => number) => Storage | Promise<Storage>) {
  test("wiki provenance follows replacement and chosen terms belong to one library and prompt", async (context) => {
    const store = await factory(Date.now);
    context.after(() => store.close());
    const s = { owner: "a", library: "b", targetLang: "zh-CN", prompts: "1" };
    const entry = { key: "x", source: "sample", translation: "样本" };
    const from = { provider: "fake", model: "m", effort: "none", promptVersion: 1 };
    await store.saveTranslation(s.owner, entry, { ...from, wikiDigest: "d" });
    assert.equal(await store.wikiDigest(entry.key), "d");
    await store.saveTranslation(s.owner, entry, from);
    assert.equal(await store.wikiDigest(entry.key), undefined);
    const terms = new Map([
      ["sample", "样本"],
      ["ordinary", ""],
    ]);
    await store.saveTerms(s, terms);
    for (const key of Object.keys(s))
      assert.equal((await store.chosenTerms({ ...s, [key]: "other" })).size, 0);
    const other = { ...s, library: "other" };
    await store.saveTerms(other, terms);
    await store.erase(s.owner, s.library);
    assert.equal((await store.chosenTerms(s)).size, 0);
    assert.deepEqual(await store.chosenTerms(other), terms);
  });
  test("limits count reservations and unknown attempts and end with the day", async (context) => {
    let now = Date.UTC(2026, 11, 23, 12);
    const store = await factory(() => now);
    context.after(() => store.close());
    const limits = { dailyUsd: 1, monthlyUsd: 1.5 };
    const reserve = (reservedUsd: number) =>
      store.startAttempt({ owner: "o", account: "k", model: "m", units: 1, reservedUsd }, limits);
    const results = await Promise.all([reserve(0.6), reserve(0.6)]);
    assert.equal(results.filter((id) => id !== null).length, 1);
    const first = results.find((id) => id !== null)!;
    assert.equal(await reserve(0.6), null, "an outstanding reservation counts");
    await store.settleAttempt(
      first,
      { input: 100, cachedInput: 0, cacheWrite: 0, output: 50, reasoning: 0 },
      0.1,
    );
    const second = (await reserve(0.6))!;
    await store.abandonAttempt(second, true);
    assert.equal(await reserve(0.6), null, "an unknown attempt counts in full");
    await store.abandonAttempt((await reserve(0.2))!, false);
    assert.ok(Math.abs((await store.spent("k")).dayUsd - 0.7) < 1e-9);
    const { days, recent } = await store.usage("k", 1, 3);
    assert.deepEqual(
      recent.map((r) => r.state),
      ["refused", "lost", "settled"],
    );
    assert.deepEqual(days, [
      {
        day: "2026-12-23",
        requests: 2,
        lost: 1,
        units: 2,
        usd: 0.7,
        tokensInput: 100,
        tokensOutput: 50,
      },
    ]);
    assert.deepEqual(await store.spent("other"), { dayUsd: 0, monthUsd: 0 });
    now += 86_400_000;
    assert.ok(await reserve(0.7));
    assert.equal(await reserve(0.2), null, "the month has its own limit");
  });
  test("eviction keeps text that a document still uses until space runs out", async (context) => {
    let now = Date.UTC(2026, 0, 1);
    const store = await factory(() => now);
    context.after(() => store.close());
    const from = { provider: "p", model: "m", effort: "none", promptVersion: 1 };
    const save = (key: string) =>
      store.saveTranslation("o", { key, source: key, translation: "x".repeat(4_000) }, from);
    const identity = { owner: "o", library: "l", path: "p.md", targetLang: "zh-CN" };
    await save("orphan");
    await save("used");
    now += 60 * 86_400_000;
    await store.saveVersion(identity, {
      lineage: "main",
      revision: 1,
      digest: "d",
      units: [{ key: "used", kind: "prose", source: "used" }],
    });
    now += 40 * 86_400_000;
    await store.collect(1 << 30);
    assert.deepEqual([...(await store.translations(["orphan", "used"])).keys()], ["used"]);
    for (let i = 0; i < 200; i++) await save(`k${i}`);
    const cap = (await store.sizeBytes()) * 0.7;
    assert.equal(await store.collect(cap, new Set(["l\0p.md"])), true);
    assert.equal((await store.translations(["used"])).size, 1);
  });

  test("two newest versions, trusted lineage and shared translations survive selective erase", async (context) => {
    const store = await factory(Date.now);
    context.after(() => store.close());
    const doc = { owner: "o", library: "l", path: "p", targetLang: "zh-CN" };
    for (const n of [3, 1, 2]) await store.saveVersion(doc, version(n));
    assert.equal(await store.baseFor(doc, version(1)), undefined);
    assert.deepEqual(await store.baseFor(doc, version(3)), {
      trusted: true,
      units: version(2).units,
    });
    assert.deepEqual(
      await store.baseFor(doc, { ...version(4, "branch"), units: version(3).units }),
      { trusted: false, units: version(3).units },
    );
    const other = { ...doc, library: "other" };
    await store.saveVersion(other, version(3));
    for (const key of ["2", "3"])
      await store.saveTranslation(
        "o",
        { key, source: "sample", translation: key },
        { provider: "p", model: "m", effort: "none", promptVersion: 1 },
      );
    assert.equal(await store.erase("o", "l"), true);
    assert.equal(await store.baseFor(doc, version(4)), undefined);
    assert.deepEqual(await store.translations(["2", "3"]), new Map([["3", "3"]]));
    await store.erase("o", "other");
    assert.equal((await store.translations(["3"])).size, 0);
  });
}
