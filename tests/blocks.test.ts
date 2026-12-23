import assert from "node:assert/strict";
import { test } from "node:test";
import type { ClientUnit } from "../src/api.ts";
import type { Row } from "../src/client.ts";
import { segment } from "../src/segment.ts";
import { blocksOf, placeUnits, shown } from "../web/src/blocks.ts";
import { everyDay } from "../web/src/format.ts";

const SOURCE = `# Title

- One [link][a].
- Two.

\`\`\`sh
run
\`\`\`

[a]: https://example.com
`;

test("the console shows a block by the state of all its units", () => {
  const units: ClientUnit[] = segment(SOURCE).map((unit) => ({ ...unit, key: `${unit.index}` }));
  const blocks = placeUnits(blocksOf(SOURCE), units);
  assert.deepEqual(
    blocks.map((block) => block.units),
    [[0], [1, 2], []],
  );
  assert.equal(blocks[1]!.definitions, "[a]: https://example.com");
  const rows: Row[] = [{ view: "provisional", text: "标" }, { view: "source" }, { view: "source" }];
  const look = (block: number) => shown(SOURCE, blocks[block]!, units, (i) => rows[i]!);
  assert.deepEqual(look(0), { state: "draft", text: "标" });
  assert.equal(look(1).state, "waiting");
  assert.equal(look(2).state, "same");
  // Drafts inside a list would be read as Markdown, so they wait.
  rows[1] = { view: "provisional", text: "一 [li" };
  assert.equal(look(1).text, blocks[1]!.source);
  rows[1] = { view: "current", text: "一。" };
  assert.deepEqual(look(1), { state: "partial", text: "- 一。\n- Two." });
  rows[2] = { view: "unverified", text: "二", reason: "numbers: missing 2" };
  assert.deepEqual(look(1), {
    state: "rejected",
    text: "- 一。\n- Two.",
    rejected: 1,
    reason: "numbers: missing 2",
    offered: "- 一。\n- 二",
  });
  rows[2] = { view: "current", text: "二。" };
  assert.deepEqual(look(1), { state: "current", text: "- 一。\n- 二。" });
});

test("days without a request are shown as zero", () => {
  const day = { requests: 1, lost: 0, units: 2, usd: 0.1, tokensInput: 1, tokensOutput: 1 };
  const days = everyDay([{ day: "2026-02-28", ...day }], Date.UTC(2026, 2, 2, 1), 4);
  assert.deepEqual(
    days.map((item) => [item.day, item.usd]),
    [
      ["2026-02-27", 0],
      ["2026-02-28", 0.1],
      ["2026-03-01", 0],
      ["2026-03-02", 0],
    ],
  );
});
