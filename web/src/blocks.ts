// What the reading view shows for each top-level block of a document. No DOM, no React.
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import type { ClientUnit } from "../../src/api.ts";
import type { Row } from "../../src/client.ts";
import { assembleRange } from "../../src/compose.ts";

export interface Block {
  from: number;
  to: number;
  source: string;
  /** Indexes of the units inside. Without any, such as for code, nothing is translated. */
  units: number[];
  /** Link definitions of the document, which every block needs to render alone. */
  definitions: string;
}

export interface Shown {
  /** `partial` has some checked text; `draft` is unchecked and must stay plain text. */
  state: "same" | "waiting" | "partial" | "draft" | "updating" | "current" | "rejected";
  text: string;
  /** For `rejected`: how many units, why the first, and the unchecked text if any. */
  rejected?: number;
  reason?: string;
  offered?: string;
}

const parser = unified().use(remarkParse).use(remarkGfm);

export function blocksOf(source: string): Omit<Block, "units">[] {
  const nodes = parser.parse(source).children.map(({ type, position }) => ({
    type,
    from: position!.start.offset!,
    to: position!.end.offset!,
  }));
  const definitions = nodes
    .filter(({ type }) => type === "definition")
    .map(({ from, to }) => source.slice(from, to))
    .join("\n");
  return nodes
    .filter(({ type }) => type !== "definition")
    .map(({ from, to }) => ({ from, to, source: source.slice(from, to), definitions }));
}

export function placeUnits(
  blocks: readonly Omit<Block, "units">[],
  units: readonly ClientUnit[],
): Block[] {
  let next = 0;
  return blocks.map((block) => {
    const inside: number[] = [];
    while (next < units.length && units[next]!.from < block.to) {
      if (units[next]!.from >= block.from) inside.push(units[next]!.index);
      next++;
    }
    return { ...block, units: inside };
  });
}

const checked = ({ view }: Row) => view === "current" || view === "updating";

export function shown(
  document: string,
  block: Block,
  plan: readonly ClientUnit[],
  row: (index: number) => Row,
): Shown {
  if (!block.units.length) return { state: "same", text: block.source };
  const rows = new Map(block.units.map((index) => [index, row(index)]));
  const all = [...rows.values()];
  const assembled = (accept: (row: Row) => boolean) =>
    assembleRange(
      document,
      block.from,
      block.to,
      block.units.map((index) => plan[index]!),
      ({ index }) => {
        const found = rows.get(index)!;
        return accept(found) ? found.text : undefined;
      },
    );
  const text = assembled(checked);
  if (all.every(({ view }) => view === "current")) return { state: "current", text };
  const [only] = all;
  if (all.length === 1 && only!.view === "provisional")
    return { state: "draft", text: only!.text ?? "" };
  const rejected = all.filter(({ view }) => view === "unverified" || view === "failed");
  // One rejected cell says little while the rest of a table is still on its way.
  if (rejected.length && !all.some(({ view }) => view === "source" || view === "provisional")) {
    const hasText = all.some((item) => item.view === "unverified" && item.text !== undefined);
    return {
      state: "rejected",
      text,
      rejected: rejected.length,
      reason: rejected[0]!.reason ?? "the provider gave no usable answer",
      ...(hasText ? { offered: assembled((item) => item.text !== undefined) } : {}),
    };
  }
  if (all.every(checked)) return { state: "updating", text };
  return { state: all.some(checked) ? "partial" : "waiting", text };
}
