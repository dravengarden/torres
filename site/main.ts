import { alignEdits } from "../src/align.ts";
import { translationKey } from "../src/key.ts";
import { keywordsChanged } from "../src/protected.ts";
import { segment, type Unit } from "../src/segment.ts";
import { rejection } from "../src/validate.ts";
import { CHINESE, documentWith, type Edits, type Slip, SLIPS, UNEDITED } from "./document.ts";

type Status = "waiting" | "draft" | "updating" | "checked" | "reused" | "unverified";

interface Block {
  unit: Unit;
  key: string;
  status: Status;
  /** What the reader sees now. */
  shown: string;
  /** What will stand here, to keep its room. */
  final: string;
  reason?: string;
}

const root = document.documentElement;
const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const chinese = () => root.dataset["ui"] === "zh";
const say = (en: string, zh: string) => (chinese() ? zh : en);
const calm = matchMedia("(prefers-reduced-motion: reduce)");

const LABELS: Record<Status, readonly [string, string]> = {
  waiting: ["Waiting", "等待"],
  draft: ["Draft", "草稿"],
  updating: ["Updating", "更新中"],
  checked: ["Checked", "已检查"],
  reused: ["Reused", "复用"],
  unverified: ["Unverified", "未通过"],
};

const memory = new Map<string, string>();
let edits: Edits = UNEDITED;
let source = documentWith(edits);
let blocks: Block[] = [];
let version = 0;
let sent = 0;
let run = 0;

const sheet = $("#blocks");
const ledger = $("#ledger");

function element(name: string, className: string, ...children: (Node | string)[]) {
  const node = document.createElement(name);
  if (className) node.className = className;
  node.append(...children);
  return node;
}

/** Code spans and links; the document uses nothing else. */
function inline(markdown: string): (Node | string)[] {
  return markdown.split(/(`[^`]+`|\[[^\]]+\]\([^)]+\))/).map((part) => {
    if (part.startsWith("`")) return element("code", "", part.slice(1, -1));
    const link = /^\[([^\]]+)\]/.exec(part);
    return link ? element("span", "link", link[1]!) : part;
  });
}

function reading({ status, shown, final }: Block): HTMLElement {
  const text = element("div", "text");
  const room = element("span", "room", ...inline(final));
  room.ariaHidden = "true";
  // A draft is unchecked, so it is plain text.
  const now = element("span", "now", ...(status === "draft" ? [shown] : inline(shown)));
  text.append(room, now);
  return text;
}

function row(block: Block): HTMLElement {
  const { unit, status, reason } = block;
  const start = source.lastIndexOf("\n", unit.from - 1) + 1;
  const depth = /^#+/.exec(source.slice(start))?.[0].length ?? 0;
  const kind = depth ? `h${depth}` : source.startsWith("- ", start) ? "item" : "prose";
  const original = element("div", "original", source.slice(start, unit.to));
  original.lang = "en";
  const translated = reading(block);
  translated.lang = "zh-CN";
  const note = element("div", "note", say(...LABELS[status]));
  if (reason) note.append(element("span", "reason", reason));
  const node = element("div", `row ${kind}`, original, translated, note);
  node.dataset["status"] = status;
  return node;
}

function copied(text: string): HTMLElement {
  const original = element("div", "original", text);
  const code = element("div", "text", element("pre", "", text.replace(/^```.*\n|\n```$/g, "")));
  const node = element("div", "row", original, code);
  node.append(element("div", "note", say("Copied", "原样复制")));
  node.dataset["status"] = "copied";
  return node;
}

function draw() {
  const rows: HTMLElement[] = [];
  let end = 0;
  for (const block of blocks) {
    const start = source.lastIndexOf("\n", block.unit.from - 1) + 1;
    const between = source.slice(end, start).trim();
    if (between) rows.push(copied(between));
    rows.push(row(block));
    end = block.unit.to;
  }
  sheet.replaceChildren(...rows);
}

function report() {
  const total = blocks.length;
  const bad = blocks.filter((block) => block.status === "unverified").length;
  const kept = total - sent;
  ledger.textContent = say(
    `Version ${version}: ${total} blocks, ${sent} sent to the model, ${kept} reused.` +
      (bad ? ` ${bad} failed its checks and was not stored.` : ""),
    `第 ${version} 版：共 ${total} 段，${sent} 段交给模型，${kept} 段复用。` +
      (bad ? `${bad} 段没有通过检查，未保存。` : ""),
  );
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-edit]"))
    button.ariaPressed = String(edits[button.dataset["edit"] as keyof Edits]);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The blocks settle one after another, as the replies of a model would. */
async function translate(pending: readonly Block[], answer: (block: Block) => string) {
  const mine = ++run;
  report();
  draw();
  for (const block of pending) {
    const text = answer(block);
    block.final = text;
    if (!calm.matches) {
      await sleep(block.status === "updating" ? 650 : 120);
      for (let at = 1; block.status !== "updating" && at < text.length; at += 2) {
        if (mine !== run) return;
        block.status = "draft";
        block.shown = text.slice(0, at);
        draw();
        await sleep(24);
      }
      if (mine !== run) return;
    }
    const reason = rejection(block.unit.kind, block.unit.source, text, "zh-CN");
    block.shown = text;
    if (reason) {
      block.status = "unverified";
      block.reason = reason;
    } else {
      block.status = "checked";
      memory.set(block.key, text);
    }
    draw();
  }
  report();
}

function submit(next: Edits) {
  const before = blocks;
  edits = next;
  source = documentWith(edits);
  version++;
  const units = segment(source).map((unit) => ({
    ...unit,
    key: translationKey({ owner: "", unit, targetLang: "zh-CN", glossary: [], styleRevision: 1 }),
  }));
  const from = alignEdits(
    before.map(({ unit, key }) => ({ ...unit, key })),
    units,
  );
  blocks = units.map(({ key, ...unit }, i): Block => {
    const known = memory.get(key);
    if (known !== undefined) return { unit, key, status: "reused", shown: known, final: known };
    const old = before[from.get(i) ?? -1];
    const previous = old && memory.get(old.key);
    const final = CHINESE[unit.source]!;
    // The old translation stays in place, but not when a rule changed its strength.
    return previous && !keywordsChanged(old.unit.source, unit.source)
      ? { unit, key, status: "updating", shown: previous, final }
      : { unit, key, status: "waiting", shown: "", final };
  });
  const pending = blocks.filter((block) => block.status !== "reused");
  sent = pending.length;
  void translate(pending, (block) => CHINESE[block.unit.source]!);
}

function slip(name: Slip) {
  const { hits, spoil } = SLIPS[name];
  // Whatever was still on its way arrives now.
  for (const block of blocks) {
    const text = CHINESE[block.unit.source]!;
    memory.set(block.key, text);
    Object.assign(block, { status: "reused", shown: text, final: text });
    delete block.reason;
  }
  const block = blocks.find(({ unit }) => hits.test(unit.source))!;
  memory.delete(block.key);
  Object.assign(block, { status: "waiting", shown: "" });
  version++;
  sent = 1;
  void translate([block], () => spoil(CHINESE[block.unit.source]!));
}

for (const button of document.querySelectorAll<HTMLButtonElement>("[data-edit]"))
  button.addEventListener("click", () => {
    const name = button.dataset["edit"] as keyof Edits;
    submit({ ...edits, [name]: !edits[name] });
  });
for (const button of document.querySelectorAll<HTMLButtonElement>("[data-slip]"))
  button.addEventListener("click", () => slip(button.dataset["slip"] as Slip));
$("#restart").addEventListener("click", () => {
  memory.clear();
  blocks = [];
  version = 0;
  submit(UNEDITED);
});

const language = $<HTMLButtonElement>("#language");
function speak(ui: "en" | "zh") {
  root.dataset["ui"] = ui;
  root.lang = ui === "zh" ? "zh-CN" : "en";
  language.textContent = ui === "zh" ? "English" : "中文";
  language.lang = ui === "zh" ? "en" : "zh-CN";
  document.title = say(
    "Torres: read English Markdown in Chinese",
    "Torres：用中文阅读英文 Markdown",
  );
}
language.addEventListener("click", () => {
  const ui = chinese() ? "en" : "zh";
  speak(ui);
  try {
    localStorage.setItem("torres-ui", ui);
  } catch {
    // The choice then lasts for this visit.
  }
  draw();
  report();
});
speak(chinese() ? "zh" : "en");
submit(UNEDITED);
