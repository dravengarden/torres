import assert from "node:assert/strict";
import { test } from "node:test";
import { candidates, choices } from "../src/terms.ts";
import { parseWiki } from "../src/wiki.ts";

test("term frequency counts distinct missing blocks and excludes protected and known terms", () => {
  const wiki = parseWiki(
    "---\ntarget: zh-CN\ntorres-wiki: 1\n---\n## Terms\n|Source|Translation|Note|\n|---|---|---|\n|apple|keep||",
    "zh-CN",
  );
  const list = candidates(
    [
      "apple, pear, plum, `berry`. Peach peach peach.",
      "Apple, pear, plum, `berry`.",
      "Apple, pear, plum, `berry`.",
    ],
    wiki,
    new Map([["pear", "梨"]]),
  );
  assert.deepEqual(
    list.map((c) => c.term),
    ["plum"],
  );
  const words = Array.from(
    { length: 150 },
    (_, i) => "fruit" + String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26)),
  ).join(", ");
  const many = candidates([words, words, words], undefined, new Map());
  assert.equal(many.length, 128);
  assert.deepEqual(
    choices("1|果\n2|keep\n3|bad!\n4|果\n4|果\n129|果", many.slice(0, 4), "zh-CN"),
    new Map([
      [many[0]!.term, "果"],
      [many[1]!.term, many[1]!.term],
      [many[2]!.term, ""],
      [many[3]!.term, ""],
    ]),
  );
});
