// Properties of the segmenter and validator over real documents:
//   node bench/corpus-check.ts <git worktree>...
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { assemble } from "../src/compose.ts";
import { estimateTokens, segment } from "../src/segment.ts";
import { rejection } from "../src/validate.ts";

const problems = new Map<string, string[]>();
const report = (kind: string, detail: string) =>
  problems.set(kind, [...(problems.get(kind) ?? []), detail]);
let documents = 0;
let units = 0;
let tokens = 0;
const started = performance.now();
for (const root of process.argv.slice(2)) {
  const files = execFileSync("git", ["-C", root, "ls-files", "-z", "*.md"], {
    encoding: "utf8",
    maxBuffer: 1 << 28,
  });
  for (const file of files.split("\0").filter(Boolean)) {
    let text: string;
    try {
      text = readFileSync(join(root, file), "utf8");
    } catch {
      continue;
    }
    documents++;
    const all = segment(text);
    units += all.length;
    if (assemble(text, all, () => undefined) !== text) report("not lossless", file);
    const again = segment(assemble(text, all, (unit) => unit.source));
    const changed = all.findIndex((unit, i) => again[i]?.source !== unit.source);
    if (changed >= 0 || again.length !== all.length)
      report("not stable", `${file}: ${JSON.stringify(all[changed]?.source.slice(0, 160))}`);
    for (const unit of all) {
      tokens += estimateTokens(unit.source);
      const reason = rejection(unit.kind, unit.source, unit.source, "und");
      if (reason)
        report("rejects its own source", `${file}: ${reason}: ${unit.source.slice(0, 120)}`);
    }
  }
}
console.log({ documents, units, tokens, ms: Math.round(performance.now() - started) });
for (const [kind, details] of problems) {
  console.log(`${kind}: ${details.length}`);
  for (const detail of details.slice(0, 8)) console.log(`  ${detail}`);
}
process.exitCode = problems.size ? 1 : 0;
