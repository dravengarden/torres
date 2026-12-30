import { candidateText } from "./protected.ts";
import { segment, type Unit } from "./segment.ts";
import type { Wiki } from "./wiki.ts";

export interface Block {
  file: string;
  line: number;
  raw: string;
  unit: Unit;
}
export function blocks(file: string, source: string): Block[] {
  let line = 1,
    offset = 0;
  return segment(source).map((unit) => {
    line += source.slice(offset, unit.from).match(/\r\n?|\n/g)?.length ?? 0;
    offset = unit.from;
    return { file, line, raw: source.slice(unit.from, unit.to), unit };
  });
}

const stop = new Set(
  "the and that this those these are was were has have had not but for from with into when where which its their they them then than now only can could may might will would should must all any some both each every between before after during over under without until while also either neither such other more does did been being there through what who how why about still never always first one two three per via out use used using new same because already another".split(
    " ",
  ),
);
// Fold regular noun plurals when counting and excluding known terms.
function singular(word: string) {
  if (word.length <= 3 || /(?:ss|us|is|alias|series)$/.test(word)) return word;
  if (/[^aeiou]ies$/.test(word)) return word.slice(0, -3) + "y";
  if (/(?:cache|niche)s$/.test(word)) return word.slice(0, -1);
  if (/(?:ch|sh|ss|x|zz|status|alias)es$/.test(word)) return word.slice(0, -2);
  return word.replace(/s$/, "");
}

const wikiKey = (term: string) => term.toLowerCase().split(/\s+/).map(singular).join(" ");

function* words(raw: string) {
  const text = candidateText(raw).replace(/https?:\/\/\S+|\S*[/\\_]\S*|\b[\w-]+\.[\w.-]+\b/g, (s) =>
    "…".repeat(s.length),
  );
  const matches = [...text.matchAll(/(?<![\p{L}\w-])\p{L}+(?:-\p{L}+)*(?![\p{L}\w-])/gu)];
  const tokens = matches.map((m) => {
    const word = m[0].toLowerCase(),
      key = singular(word);
    return (key.length < 3 && /^[a-z]+$/.test(key)) || stop.has(word) || stop.has(key) ? "" : key;
  });
  const joins = (i: number) =>
    !!tokens[i] &&
    !!tokens[i + 1] &&
    /^\s+$/.test(text.slice(matches[i]!.index + matches[i]![0].length, matches[i + 1]!.index));
  for (const [i, m] of matches.entries()) {
    const term = tokens[i],
      index = m.index;
    if (!term) continue;
    yield { term, index, spelling: m[0], alone: !joins(i - 1) && !joins(i) };
    if (joins(i))
      yield {
        term: term + " " + tokens[i + 1],
        index,
        spelling: m[0] + " " + matches[i + 1]![0],
        alone: !joins(i - 1) && !joins(i + 1),
      };
  }
}

interface Place {
  file: string;
  line: number;
  excerpt: string;
  alone: boolean;
}
interface Stats {
  files: Set<string>;
  blocks: number;
  hits: number;
  alone: number;
  spellings: Map<string, number>;
  places: Place[];
}
export function candidates(input: Block[], wiki: Wiki | undefined, limit: number) {
  const known = new Set(wiki?.terms.map((e) => wikiKey(e.term)));
  const stats = new Map<string, Stats>();
  for (const { file, line, raw } of input) {
    const seen = new Map<string, Place>();
    for (const { term, index, spelling, alone } of words(raw)) {
      if (known.has(term) || term.length > 80) continue;
      let row = stats.get(term);
      if (!row) {
        row = { files: new Set(), blocks: 0, hits: 0, alone: 0, spellings: new Map(), places: [] };
        stats.set(term, row);
      }
      row.files.add(file);
      row.hits++;
      if (alone) row.alone++;
      row.spellings.set(spelling, (row.spellings.get(spelling) ?? 0) + 1);
      if (seen.has(term) && (!alone || seen.get(term)!.alone)) continue;
      const start = Math.max(0, Math.min(index - 40, raw.length - 120));
      seen.set(term, {
        file,
        line: line + (raw.slice(0, index).match(/\r\n?|\n/g)?.length ?? 0),
        excerpt: raw
          .slice(start, start + 120)
          .replace(/\s+/g, " ")
          .trim(),
        alone,
      });
    }
    for (const [term, place] of seen) {
      const row = stats.get(term)!;
      row.blocks++;
      row.places.push(place);
      row.places = row.places.toSorted((a, b) => Number(b.alone) - Number(a.alone)).slice(0, 3);
    }
  }
  return [...stats.values()]
    .filter((r) => r.blocks >= 2)
    .toSorted((a, b) => b.files.size - a.files.size || b.blocks - a.blocks || b.hits - a.hits)
    .slice(0, limit)
    .map((r) => ({
      term: [...r.spellings].toSorted((a, b) => b[1] - a[1])[0]![0],
      files: r.files.size,
      blocks: r.blocks,
      occurrences: r.hits,
      mostlyInPhrases: r.alone * 2 < r.hits,
      places: r.places,
    }));
}
