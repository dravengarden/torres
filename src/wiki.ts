import { createHash } from "node:crypto";
import { type GlossaryEntry, matchingGlossary } from "./key.ts";
import { estimateTokens, parseFragment } from "./segment.ts";

export const WIKI_LIMIT = 4000;
export interface Wiki {
  tokens: number;
  prefix: string;
  digest: string;
  terms: GlossaryEntry[];
  overflow: GlossaryEntry[];
}

export class WikiError extends Error {}

function check(ok: unknown, line: number, reason: string): asserts ok {
  if (!ok) throw new WikiError(`Invalid wiki at line ${line}: ${reason}`);
}
function tableCells(row: string) {
  const cells: string[] = [];
  let cell = "";
  const line = row.trim();
  for (let i = line.startsWith("|") ? 1 : 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\\" && line[i + 1] === "|") {
      cell += "|";
      i++;
    } else if (ch === "\\" && line[i + 1] === "\\") {
      cell += "\\\\";
      i++;
    } else if (ch === "|") {
      cells.push(cell.trim());
      cell = "";
    } else cell += ch;
  }
  if (cell) cells.push(cell.trim());
  return cells;
}

export function parseWiki(text: string, target?: string): Wiki {
  check(typeof text === "string", 1, "expected text");
  const lines = text.split(/\r\n?|\n/).map((s) => s.trimEnd());
  const sections = ["Background", "Terms", "Style", "Examples"];
  const content = new Map<string, string[]>();
  const entries = new Map<string, GlossaryEntry>();
  const fields = new Set<string>();
  // Let the Markdown parser distinguish real headings from examples inside fences.
  const headings = new Set<number>();
  let offset = 0;
  let section = "",
    front = true,
    table = 0,
    heading = 1;
  check(lines[0] === "---", 1, "expected front matter");
  for (const [i, line] of lines.entries()) {
    const n = i + 1;
    const start = offset;
    if (!front) offset += line.length + 1;
    check(line.isWellFormed() && !line.includes("\0"), n, "invalid character");
    if (!i) continue;
    if (!line) {
      if (section && section !== "Terms" && content.get(section)!.length)
        content.get(section)!.push("");
      continue;
    }
    if (front) {
      if (line === "---") {
        check(fields.size === 2, n, "missing field");
        front = false;
        for (const node of parseFragment(lines.slice(n).join("\n")))
          if (node.name === "ATXHeading1" || node.name === "ATXHeading2") headings.add(node.from);
        continue;
      }
      const field = /^(torres-wiki|target):\s+(.+)$/.exec(line);
      check(field && !fields.has(field[1]!), n, "invalid or duplicate field");
      fields.add(field[1]!);
      if (field[1] === "target") target ??= field[2];
      check(field[2] === (field[1] === "target" ? target : "1"), n, "wrong version or target");
      continue;
    }
    if (headings.has(start)) {
      const name = /^##\s+(.+)$/.exec(line)?.[1];
      check(
        name && sections.includes(name) && !content.has(name),
        n,
        "unknown or repeated section",
      );
      section = name;
      content.set(section, []);
      if (section === "Terms") heading = n;
      continue;
    }
    check(section, n, "expected section");
    if (section !== "Terms") {
      content.get(section)!.push(line);
      continue;
    }
    const cells = tableCells(line);
    check(cells.length === 3, n, "expected three columns");
    const [term, value, note] = cells as [string, string, string];
    if (table === 0)
      check(cells.join("|") === "Source|Translation|Note", n, "expected table header");
    else if (table === 1)
      check(
        cells.every((c) => /^:?-{3,}:?$/.test(c)),
        n,
        "expected separator",
      );
    else {
      check(term && value, n, "empty term or translation");
      const key = term.toLowerCase();
      const entry = {
        term,
        translation: value === "keep" ? term : value,
        ...(note ? { note } : {}),
      };
      const old = entries.get(key);
      check(!old || JSON.stringify(old) === JSON.stringify(entry), n, "conflicting term");
      entries.set(key, entry);
    }
    table++;
  }
  check(!front, lines.length, "unclosed front matter");
  check(!content.has("Terms") || table >= 2, heading, "incomplete table");
  for (const body of content.values()) while (body.at(-1) === "") body.pop();
  const terms = [...entries.values()].toSorted((a, b) => (a.term < b.term ? -1 : 1));
  const render = (rows: GlossaryEntry[]) =>
    sections
      .flatMap((name) => {
        if (name === "Terms") return rows.length ? ["## Terms", ...rows.map(termLine)] : [];
        return content.has(name) ? ["## " + name, ...content.get(name)!] : [];
      })
      .join("\n");
  const base = render([]);
  const baseTokens = estimateTokens(base);
  check(
    baseTokens <= WIKI_LIMIT,
    lines.length,
    `wiki exceeds ${WIKI_LIMIT} tokens (${baseTokens} before terms)`,
  );
  let count = 0;
  let end = terms.length;
  while (count < end) {
    const mid = Math.ceil((count + end) / 2);
    if (estimateTokens(render(terms.slice(0, mid))) <= WIKI_LIMIT) count = mid;
    else end = mid - 1;
  }
  const prefix = render(terms.slice(0, count));
  const digest = createHash("sha256")
    .update(JSON.stringify([1, target, base, terms]))
    .digest("hex");
  return {
    tokens: estimateTokens(render(terms)),
    prefix,
    digest,
    terms,
    overflow: terms.slice(count),
  };
}

const termLine = (e: GlossaryEntry) =>
  `- ${e.term} → ${e.translation}${e.note ? " (" + e.note + ")" : ""}`;

/** Only matching terms outside the cached prefix precede the numbered blocks. */
export function wikiOverflow(wiki: Wiki | undefined, units: readonly { source: string }[]): string {
  if (!wiki?.overflow.length) return "";
  const matches = matchingGlossary(units.map((unit) => unit.source).join("\n"), wiki.overflow);
  return matches.length ? ["Wiki terms", ...matches.map(termLine), ""].join("\n") : "";
}
