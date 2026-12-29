import assert from "node:assert/strict";
import { test } from "node:test";
import { CHINESE, documentWith, SLIPS } from "../site/document.ts";
import { segment } from "../src/segment.ts";
import { rejection } from "../src/validate.ts";

const flags = [false, true];
const versions = flags.flatMap((limit) =>
  flags.flatMap((rule) =>
    flags.flatMap((added) =>
      flags.map((wrapped) => segment(documentWith({ limit, rule, added, wrapped }))),
    ),
  ),
);

test("every version of the website's document has a translation that passes", () => {
  for (const units of versions)
    for (const { kind, source } of units) {
      const chinese = CHINESE[source];
      assert.ok(chinese, source);
      assert.equal(rejection(kind, source, chinese, "zh-CN"), null, source);
    }
});

test("every mistake that the website shows is rejected", () => {
  for (const units of versions)
    for (const { hits, spoil } of Object.values(SLIPS)) {
      const unit = units.find(({ source }) => hits.test(source))!;
      assert.ok(rejection(unit.kind, unit.source, spoil(CHINESE[unit.source]!), "zh-CN"));
    }
});
