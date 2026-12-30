import assert from "node:assert/strict";
import { test } from "node:test";
import { alignEdits } from "../src/align.ts";
import { contextClass, translationKey } from "../src/key.ts";
import { instructions, ReplyReader, type ReplyEvent, requestInput } from "../src/prompt.ts";
import { assemble, assembleRange } from "../src/compose.ts";
import { segment, type Unit } from "../src/segment.ts";
import { rejection } from "../src/validate.ts";

const sources = (text: string) => segment(text).map((unit) => unit.source);

test("nested lists, quotes and mixed items yield their prose and keep everything else", () => {
  const text = [
    "---",
    "title: Not translated",
    "---",
    "# Guide #",
    "",
    "- Outer text that is",
    "  wrapped.",
    "  - [x] Inner task",
    "",
    "  ```sh",
    "  echo code",
    "  ```",
    "",
    "> Quoted prose",
    "> on two lines.",
    "",
    "Setext",
    "------",
    "",
    "`only code`",
    "",
  ].join("\r\n");
  assert.deepEqual(sources(text), [
    "Guide",
    "Outer text that is wrapped.",
    "Inner task",
    "Quoted prose on two lines.",
    "Setext",
  ]);
  const units = segment(text);
  assert.equal(
    assemble(text, units, () => undefined),
    text,
  );
  const translated = assemble(text, units, (unit) => `T${unit.index}`);
  assert.equal(
    translated,
    text
      .replace("Guide", "T0")
      .replace("Outer text that is\r\n  wrapped.", "T1")
      .replace("Inner task", "T2")
      .replace("Quoted prose\r\n> on two lines.", "T3")
      .replace("Setext", "T4"),
  );
});

test("a hard line break survives with its container prefix, a soft wrap does not", () => {
  const text = "> - One  \n>   two\n>   three";
  const [unit] = segment(text);
  assert.equal(unit!.source, "One\\\ntwo three");
  assert.equal(
    assemble(text, [unit!], () => "一\\\n二"),
    "> - 一\\\n>   二",
  );
});

const keyOf = (unit: Unit, owner = "o") =>
  translationKey({ owner, unit, targetLang: "zh-CN", glossary: [], styleRevision: 1 });

test("table cells carry their header and row, and repeated short text is told apart by place", () => {
  const units = segment(
    "# A\n\n## Delivery\n\n| Name | State |\n|---|---|\n| Job | Open |\n\n# B\n\n## Delivery\n\nOpen\n",
  );
  const cell = units.find((unit) => unit.kind === "cell" && unit.source === "Open")!;
  assert.deepEqual([cell.column, cell.rowLabel], ["State", "Job"]);
  const [first, second] = units.filter((unit) => unit.source === "Delivery");
  assert.notEqual(keyOf(first!), keyOf(second!));
  assert.notEqual(keyOf(first!), keyOf(first!, "another owner"));
  const long = "This sentence is long enough to explain itself in any place.";
  const [x, y] = segment(`# A\n\n${long}\n\n# B\n\n${long.replace(" is", "\nis")}\n`).filter(
    (unit) => unit.kind === "prose",
  );
  assert.deepEqual(contextClass(x!), []);
  assert.equal(keyOf(x!), keyOf(y!), "a reflowed paragraph keeps its translation");
});

const check = (source: string, text: string, kind: Unit["kind"] = "prose") =>
  rejection(kind, source, text, "zh-CN");

test("validation compares protected text and structure", () => {
  const source =
    "The service MUST NOT retry `run` after 30 seconds; see [docs](a.md) and req-9d4t6a.";
  const good = "服务 MUST NOT 在 30 秒后重试 `run`；参见 [文档](a.md) 和 req-9d4t6a。";
  assert.equal(check(source, good), null);
  assert.match(check(source, good.replace("MUST NOT", "MUST"))!, /keywords/);
  assert.match(check(source, good.replace("30", "20"))!, /numbers/);
  assert.match(check(source, good.replace("a.md", "b.md"))!, /links/);
  assert.match(check(source, good.replace("`run`", "run"))!, /code/);
  assert.match(check(source, `# ${good}`)!, /structure/);
  assert.match(
    check("A plain sentence with several words", "A plain sentence with several words")!,
    /not translated/,
  );
  assert.match(check("Left or right", "左 | 右", "cell")!, /column/);
  assert.equal(check("Two runs", "2 次运行"), null);
});

const alignable = (...texts: string[]) =>
  texts.map((source) => ({ key: source, kind: "prose", source }));

test("an edited unit finds its earlier version, a swap or an ambiguous edit does not", () => {
  const intro = "An unchanged introduction paragraph.";
  const before = alignable(
    intro,
    "The worker retries the job after ten seconds and then stops.",
    "Other.",
  );
  assert.deepEqual(
    [
      ...alignEdits(
        before,
        alignable(
          "New first.",
          intro,
          "The worker retries the job after twenty seconds and then stops.",
          "Other.",
        ),
      ),
    ],
    [[2, 1]],
  );
  assert.deepEqual(
    [
      ...alignEdits(
        alignable("Wait 10 s before a retry and 60 s before a stop."),
        alignable("Wait 60 s before a retry and 10 s before a stop."),
      ),
    ],
    [],
  );
  assert.deepEqual(
    [
      ...alignEdits(
        alignable("Set the limit of queue A to five.", "Set the limit of queue B to five."),
        alignable("Set the limit of queue C to five."),
      ),
    ],
    [],
  );
});

test("the prompt prefix does not depend on the request", () => {
  const style = {
    targetLang: "zh-CN",
    notes: "",
    glossary: [
      { term: "b", translation: "2" },
      { term: "a", translation: "1" },
    ],
  };
  assert.equal(
    instructions(style),
    instructions({ ...style, glossary: style.glossary.toReversed() }),
  );
  const input = requestInput("c0de", [
    {
      kind: "prose",
      source: "New",
      path: ["S"],
      previous: { source: "Old", translation: "旧" },
    },
    { kind: "prose", source: "Next", path: ["S"] },
  ]);
  assert.equal(
    input,
    "<<c0de context>>\nSection: S\n<<c0de 1 was>>\nOld\n<<c0de 1 was translated>>\n旧\n<<c0de 1>>\nNew\n<<c0de 2>>\nNext",
  );
});

test("a streamed reply gives the same blocks however it is cut, and never a truncated one", () => {
  const reply =
    "<<c0de 1>>\n一 < 二 <<x>>\n<<c0de 2>>\n三\n<<c0de 9>>\n?\n<<c0de 1>>\n重复\n<<c0de end>>\nextra";
  for (let size = 1; size <= reply.length; size++) {
    const reader = new ReplyReader("c0de", 3);
    const events: ReplyEvent[] = [];
    for (let i = 0; i < reply.length; i += size)
      events.push(...reader.push(reply.slice(i, i + size)));
    assert.deepEqual(
      events.filter((event) => event.type === "block"),
      [
        { type: "block", index: 0, text: "一 < 二 <<x>>" },
        { type: "block", index: 1, text: "三" },
      ],
    );
    const shown = events.flatMap((event) =>
      event.type === "delta" && event.index === 0 ? [event.text] : [],
    );
    assert.equal(shown.join("").trim(), "一 < 二 <<x>>");
    assert.equal(reader.ended, true);
  }
  const cut = new ReplyReader("c0de", 1);
  assert.equal(
    cut.push("<<c0de 1>>\n一半").some((event) => event.type === "block"),
    false,
  );
});

test("a reply that completed without its end marker keeps the last block", () => {
  for (const tail of [
    "",
    "\n",
    "\n<<c0de end",
    "\n<<c0de end>",
    "\n<<end>>",
    "\n<<c0de",
    "\n<<c0de end`",
  ]) {
    const reader = new ReplyReader("c0de", 2);
    reader.push(`<<c0de 1>>\n一\n<<c0de 2>>\n二${tail}`);
    assert.deepEqual(
      reader.finish().filter((event) => event.type === "block"),
      [{ type: "block", index: 1, text: "二" }],
      JSON.stringify(tail),
    );
    assert.deepEqual(reader.finish(), []);
  }
});

test("a part of a document is assembled from the units inside it", () => {
  const source = "# Title\n\n- First item\n  goes on\n- Second item\n";
  const units = segment(source);
  const from = source.indexOf("- First");
  const to = source.indexOf("\n- Second");
  assert.equal(
    assembleRange(source, from, to, units, () => "第一项\n继续"),
    "- 第一项\n  继续",
  );
  assert.equal(
    assembleRange(source, 0, 7, units, () => "标题"),
    "# 标题",
  );
});

test("the time to segment grows with the document, not with its square", () => {
  const text = "A paragraph with some words.\n\n".repeat(100_000);
  const started = performance.now();
  assert.equal(segment(text).length, 100_000);
  // Reading back to the start for every unit takes several times longer.
  assert.ok(performance.now() - started < 5_000);
});

const lastBlock = (end: string) => {
  const reader = new ReplyReader("a1b2c3", 1);
  const events = [...reader.push(`<<a1b2c3 1>>\n使用 <code>x</code>${end}`), ...reader.finish()];
  return events.find((event) => event.type === "block");
};

test("a badly written end marker is not part of the last block", () => {
  for (const end of ["", "\n<code end>", "\n<<code end>>", "\n<a1b2c3 end>", "\n<<end>>"])
    assert.deepEqual(lastBlock(end), { type: "block", index: 0, text: "使用 <code>x</code>" }, end);
});
