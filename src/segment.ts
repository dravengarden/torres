import type { SyntaxNode } from "@lezer/common";
import { GFM, parser, type MarkdownConfig } from "@lezer/markdown";

/** Bump when the same document can yield different units. */
export const SEGMENTER_VERSION = 1;

export type UnitKind = "heading" | "prose" | "cell";

export interface Unit {
  index: number;
  kind: UnitKind;
  /** Markdown without container prefixes, markers and soft line wraps. */
  source: string;
  /** The byte-exact range of the document that a translation replaces. */
  from: number;
  to: number;
  /** What a further line of this unit starts with, such as `> `. */
  linePrefix: string;
  /** Titles of the enclosing sections, outermost first. */
  path: readonly string[];
  /** Table cells only: the column's header and the row's first cell. */
  column?: string;
  rowLabel?: string;
}

export const childrenOf = (node: SyntaxNode): SyntaxNode[] => {
  const nodes: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) nodes.push(child);
  return nodes;
};

function frontmatterEnd(text: string): number {
  return /^\uFEFF?---[ \t]*\r?\n[\s\S]*?^---[ \t]*(?=\r?$)/m.exec(text)?.[0].length ?? 0;
}

/** Block grammars that Lezer's GFM lacks. Their content is never translated. */
function extensions(text: string, frontmatter: boolean): MarkdownConfig {
  const front = frontmatter && /^\uFEFF?---/.test(text) ? frontmatterEnd(text) : 0;
  return {
    defineNodes: ["Frontmatter", "DisplayMath", "FootnoteDefinition"].map((name) => ({
      name,
      block: true,
    })),
    parseBlock: [
      {
        name: "Frontmatter",
        before: "HorizontalRule",
        parse(cx) {
          if (!front || cx.lineStart !== 0) return false;
          while (cx.lineStart < front && cx.nextLine());
          cx.addElement(cx.elt("Frontmatter", 0, front));
          return true;
        },
      },
      {
        name: "DisplayMath",
        before: "FencedCode",
        parse(cx, line) {
          const rest = line.text.slice(line.pos);
          if (!/^\$\$(?!\$)/.test(rest) || line.indent - line.baseIndent >= 4) return false;
          const start = cx.lineStart + line.pos;
          const closed = rest.slice(2).trimEnd().endsWith("$$");
          if (!closed) while (cx.nextLine() && !/^\s*\$\$\s*$/.test(line.text));
          if (closed || /^\s*\$\$\s*$/.test(line.text)) cx.nextLine();
          cx.addElement(cx.elt("DisplayMath", start, cx.prevLineEnd()));
          return true;
        },
        endLeaf: (_cx, line) => /^\s*\$\$(?!\$)/.test(line.text),
      },
      {
        name: "FootnoteDefinition",
        before: "LinkReference",
        parse(cx, line) {
          if (!/^\[\^[^\]\n]+\]:/.test(line.text.slice(line.pos))) return false;
          const start = cx.lineStart + line.pos;
          while (cx.nextLine()) {
            if (line.indent - line.baseIndent >= 4 && line.text.trim()) continue;
            if (!line.text.trim() && /^ {4}|^\t/.test(cx.peekLine())) continue;
            break;
          }
          cx.addElement(cx.elt("FootnoteDefinition", start, cx.prevLineEnd()));
          return true;
        },
      },
    ],
  };
}

const inlineParser = parser.configure(GFM);
/** The top block nodes of a standalone fragment. */
export const parseFragment = (markdown: string): SyntaxNode[] =>
  childrenOf(inlineParser.parse(markdown).topNode);

/** Whether anything outside code, addresses and verification anchors is
 * written in words. A unit without any has nothing to translate. */
export function hasProse(markdown: string): boolean {
  return /\p{L}/u.test(
    markdown
      .replace(/(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, " ")
      .replace(/\]\([^)\s]*\)/g, "]")
      .replace(/<?https?:\/\/[^\s>)]+>?/g, " ")
      .replace(/<\/?[a-zA-Z][^>]*>/g, " ")
      .replace(/^\s*Verified-by:/gm, " "),
  );
}

/** A soft wrap renders as one space, also inside a code span (CommonMark 6.1),
 * so hard-wrapped source and its reflowed copy are the same unit. */
function unwrap(raw: string, quoted: boolean): string {
  const prefix = quoted ? /^[ \t]*(?:>[ \t]?)*[ \t]*/ : /^[ \t]*/;
  const lines = raw.split(/\r\n|\r|\n/).map((line, i) => (i ? line.replace(prefix, "") : line));
  return lines.reduce((joined, line) =>
    / {2,}$/.test(joined)
      ? `${joined.trimEnd()}\\\n${line}`
      : /(?<!\\)(?:\\\\)*\\$/.test(joined)
        ? `${joined}\n${line}`
        : `${joined.trimEnd()} ${line}`,
  );
}

const encoder = new TextEncoder();
/** A deterministic estimate, not a tokenizer: UTF-8 bytes / 4. */
export const estimateTokens = (text: string): number => Math.ceil(encoder.encode(text).length / 4);

const MAX_UNIT_TOKENS = 1200;

/** Independent of line wraps and indentation, so a reflow splits alike. */
const oversized = (text: string) => estimateTokens(text.replace(/\s+/g, " ")) > MAX_UNIT_TOKENS;

/** Split oversized prose after sentences, never inside inline syntax. */
function splitProse(text: string, node: SyntaxNode, from: number): [number, number][] {
  if (!oversized(text.slice(from, node.to))) return [[from, node.to]];
  const inline = childrenOf(node);
  const ranges: [number, number][] = [];
  let start = from;
  let last: { end: number; next: number } | undefined;
  for (const match of text.slice(from, node.to).matchAll(/[.!?。！？]\s+/g)) {
    const end = from + match.index + 1;
    const next = from + match.index + match[0].length;
    if (inline.some((child) => child.from < end && next <= child.to)) continue;
    if (last && oversized(text.slice(start, end))) {
      ranges.push([start, last.end]);
      start = last.next;
    }
    last = { end, next };
  }
  ranges.push([start, node.to]);
  return ranges;
}

export function segment(text: string, options: { frontmatter?: boolean } = {}): Unit[] {
  const tree = parser.configure([GFM, extensions(text, options.frontmatter ?? true)]).parse(text);
  const units: Unit[] = [];
  const path: { depth: number; title: string }[] = [];

  function add(kind: UnitKind, from: number, to: number, quoted: boolean, extra?: Partial<Unit>) {
    const raw = text.slice(from, to);
    const source = unwrap(raw, quoted).trim();
    if (!hasProse(source)) return;
    const start = from + (raw.length - raw.trimStart().length);
    const lineStart = Math.max(
      text.lastIndexOf("\n", start - 1),
      text.lastIndexOf("\r", start - 1),
    );
    units.push({
      index: units.length,
      kind,
      source,
      from: start,
      to: from + raw.trimEnd().length,
      linePrefix: text.slice(lineStart + 1, start).replace(/[^>\s]/g, " "),
      path: path.map((section) => section.title),
      ...extra,
    });
  }

  function heading(node: SyntaxNode, quoted: boolean) {
    const depth = Number(node.name.at(-1));
    const marks = node.getChildren("HeaderMark");
    const atx = node.name.startsWith("ATX");
    const from = atx ? (marks[0]?.to ?? node.from) : node.from;
    const closing = atx ? marks[1] : marks[0];
    const to = closing?.from ?? node.to;
    while (path.length && path.at(-1)!.depth >= depth) path.pop();
    add("heading", from, to, quoted);
    path.push({ depth, title: unwrap(text.slice(from, to), quoted).trim() });
  }

  function table(node: SyntaxNode) {
    let header: string[] = [];
    for (const row of childrenOf(node)) {
      if (row.name !== "TableHeader" && row.name !== "TableRow") continue;
      const cells = row.getChildren("TableCell");
      const texts = cells.map((cell) => text.slice(cell.from, cell.to).trim());
      if (row.name === "TableHeader") header = texts;
      cells.forEach((cell, i) => {
        const column = row.name === "TableRow" ? header[i] : undefined;
        const rowLabel = row.name === "TableRow" && i > 0 ? texts[0] : undefined;
        add("cell", cell.from, cell.to, false, {
          ...(column ? { column } : {}),
          ...(rowLabel ? { rowLabel } : {}),
        });
      });
    }
  }

  function visit(node: SyntaxNode, quoted: boolean) {
    if (/^(ATX|Setext)Heading[1-6]$/.test(node.name)) return heading(node, quoted);
    switch (node.name) {
      case "Paragraph":
      case "Task": {
        const marker = node.getChild("TaskMarker");
        for (const [from, to] of splitProse(text, node, marker?.to ?? node.from))
          add("prose", from, to, quoted);
        return;
      }
      case "Table":
        return table(node);
      case "Blockquote":
        return childrenOf(node).forEach((child) => visit(child, true));
      case "BulletList":
      case "OrderedList":
      case "ListItem":
        return childrenOf(node).forEach((child) => visit(child, quoted));
      // Everything else is copied: code, math, HTML, rules, definitions.
    }
  }
  childrenOf(tree.topNode).forEach((node) => visit(node, false));
  return units;
}

/** The document with some units replaced; every other byte is the original. */
export function assemble(
  text: string,
  units: readonly Unit[],
  translation: (unit: Unit) => string | undefined,
): string {
  let out = "";
  let at = 0;
  for (const unit of units) {
    const translated = translation(unit);
    if (translated === undefined) continue;
    out += text.slice(at, unit.from) + translated.replace(/\n/g, `\n${unit.linePrefix}`);
    at = unit.to;
  }
  return out + text.slice(at);
}
