import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { alignEdits } from "../src/align.ts";
import { translationKey } from "../src/key.ts";
import { segment, type Unit } from "../src/segment.ts";

export interface EditCase {
  id: string;
  old: Unit;
  new: Unit;
}

const git = (root: string, ...args: string[]) =>
  execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    maxBuffer: 1 << 28,
    stdio: ["ignore", "pipe", "ignore"],
  });
const keyed = (unit: Unit) => ({
  ...unit,
  key: translationKey({ owner: "", unit, targetLang: "", glossary: [], styleRevision: 0 }),
});
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** Real edits of the last days, at most two per file, in a stable pseudo-random
 * order, so that a rerun measures the same units. */
export function editCases(roots: readonly string[], days: number, limit: number): EditCase[] {
  const changes = roots.flatMap((root) => {
    const log = git(
      root,
      "log",
      `--since=${days} days ago`,
      "--no-merges",
      "--diff-filter=M",
      "--name-only",
      "--format=%x00%H",
      "--",
      "*.md",
    );
    return log.split("\0").flatMap((entry) => {
      const [commit, ...files] = entry.split("\n").filter(Boolean);
      return files.map((file) => ({ root, commit: commit!, file }));
    });
  });
  changes.sort((a, b) => digest(a.commit + a.file).localeCompare(digest(b.commit + b.file), "en"));
  const cases = new Map<string, EditCase>();
  const perFile = new Map<string, number>();
  for (const { root, commit, file } of changes) {
    if (cases.size >= limit) break;
    let before: string;
    let after: string;
    try {
      before = git(root, "show", `${commit}^:${file}`);
      after = git(root, "show", `${commit}:${file}`);
    } catch {
      continue;
    }
    const old = segment(before).map(keyed);
    const next = segment(after).map(keyed);
    for (const [to, from] of alignEdits(old, next)) {
      const used = perFile.get(file) ?? 0;
      if (used >= 2 || cases.size >= limit) break;
      const id = digest(old[from]!.source + next[to]!.source).slice(0, 12);
      if (cases.has(id)) continue;
      cases.set(id, { id, old: old[from]!, new: next[to]! });
      perFile.set(file, used + 1);
    }
  }
  return [...cases.values()];
}
