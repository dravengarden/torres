import type { SyntaxNode } from "@lezer/common";
import { childrenOf, parseFragment } from "./segment.ts";

/** Text a translation must carry over, in source order, by kind. */
export interface Protected {
  code: string[];
  links: string[];
  keywords: string[];
  ids: string[];
  numbers: string[];
}

const KEYWORDS =
  /(?<![\w-])(?:MUST NOT|SHALL NOT|SHOULD NOT|NOT RECOMMENDED|MUST|REQUIRED|SHALL|SHOULD|RECOMMENDED|MAY|OPTIONAL)(?![\w-])/g;
const IDS = /(?<![\w-])(?:(?:req|chg|adr)-[0-9a-hjkmnp-tv-z]{6}|CR-\d+)(?![\w-])/g;
const NUMBERS = /\d+(?:[.,:]\d+)*/g;

/** Read from the syntax tree, so that a link keeps its target and a number in
 * a code span is code. */
function scan(markdown: string, mask = false) {
  const code: string[] = [];
  const links: string[] = [];
  let prose = "";
  let at = 0;
  const skip = (node: SyntaxNode) => {
    prose += markdown.slice(at, node.from) + (mask ? "…".repeat(node.to - node.from) : " ");
    at = node.to;
  };
  function visit(node: SyntaxNode) {
    const text = markdown.slice(node.from, node.to);
    if (node.name === "InlineCode") {
      code.push(text);
      skip(node);
    } else if (node.name === "URL") {
      links.push(text.replace(/^<|>$/g, ""));
      skip(node);
    } else if (node.name === "LinkLabel" || node.name === "HTMLTag") {
      links.push(text);
      skip(node);
    } else childrenOf(node).forEach(visit);
  }
  parseFragment(markdown).forEach(visit);
  prose += markdown.slice(at);
  return { code, links, prose };
}

export function protectedText(markdown: string): Protected {
  const { code, links, prose } = scan(markdown);
  const all = (pattern: RegExp) => [...prose.matchAll(pattern)].map((match) => match[0]);
  const ids = all(IDS);
  return {
    code,
    links,
    keywords: all(KEYWORDS),
    ids,
    numbers: [...prose.replace(IDS, " ").matchAll(NUMBERS)].map((match) => match[0]),
  };
}

const flat = (p: Protected) => [...p.code, ...p.links, ...p.ids, ...p.numbers];

/** The same values in another order, such as two swapped limits. A small edit
 * of the old translation could then attach a value to the wrong subject. */
export function reordered(before: string, after: string): boolean {
  const a = flat(protectedText(before));
  const b = flat(protectedText(after));
  return a.join("\0") !== b.join("\0") && a.toSorted().join("\0") === b.toSorted().join("\0");
}

export const keywordsChanged = (before: string, after: string): boolean =>
  protectedText(before).keywords.join() !== protectedText(after).keywords.join();

const mask = (s: string) => "…".repeat(s.length);
/** Mask protected spans without shifting offsets or joining words across a span. */
export function candidateText(markdown: string) {
  return scan(markdown, true)
    .prose.replace(KEYWORDS, mask)
    .replace(IDS, mask)
    .replace(NUMBERS, mask);
}
