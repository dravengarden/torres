import { parseFragment, type UnitKind } from "./segment.ts";
import { protectedText } from "./protected.ts";

export const VALIDATOR_VERSION = 1;

function difference(expected: readonly string[], actual: readonly string[]) {
  const left = [...actual];
  const missing = expected.filter((value) => {
    const i = left.indexOf(value);
    if (i >= 0) left.splice(i, 1);
    return i < 0;
  });
  return { missing, extra: left };
}

/** Why a translation must not be shown as current, or null. These are
 * structural checks; they do not judge the wording. */
export function rejection(
  kind: UnitKind,
  source: string,
  translated: string,
  targetLang: string,
): string | null {
  const text = translated.trim();
  if (!text) return "empty";
  const blocks = parseFragment(text);
  if (blocks.length !== 1 || blocks[0]!.name !== "Paragraph") {
    // Source that itself reads as another block (such as "1." in a cell) may.
    const own = parseFragment(source);
    if (own.length !== blocks.length || own[0]?.name !== blocks[0]?.name)
      return "different Markdown structure";
  }
  if (kind !== "prose" && /\n/.test(text)) return "line break in a one-line block";
  if (kind === "cell" && /(?<!\\)\|/.test(text) && !/(?<!\\)\|/.test(source))
    return "column separator in a table cell";

  const want = protectedText(source);
  const have = protectedText(text);
  for (const name of ["code", "links", "keywords", "ids"] as const) {
    const { missing, extra } = difference(want[name], have[name]);
    if (missing.length) return `${name}: missing ${missing.slice(0, 3).join(", ")}`;
    if (extra.length) return `${name}: added ${extra.slice(0, 3).join(", ")}`;
  }
  // A translation may write "two" as 2, so only missing digits count.
  const numbers = difference(want.numbers, have.numbers).missing;
  if (numbers.length) return `numbers: missing ${numbers.slice(0, 3).join(", ")}`;

  const words = source.replace(/`[^`]*`/g, " ").match(/\b[a-z]{2,}\b/g)?.length ?? 0;
  if (targetLang.startsWith("zh") && words >= 5 && !/\p{Script=Han}/u.test(text))
    return "not translated";
  if (source.length > 60) {
    const ratio = text.length / source.length;
    if (ratio < 0.15) return "implausibly short";
    if (ratio > 2.5) return "implausibly long";
  }
  return null;
}
