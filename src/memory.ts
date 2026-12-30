import type { UsageDay, UsageRequest } from "./api.ts";
import type { Usage } from "./provider.ts";
import type {
  Storage,
  TermScope,
  Attempt,
  StoredTranslation,
  Provenance,
  DocumentIdentity,
  VersionInput,
  BaseVersion,
  Limits,
} from "./storage.ts";

const DAY = 86_400_000;
type Version = VersionInput & { seen: number; order: number };
type Request = UsageRequest & { account: string; input: number; output: number };

export class MemoryStore implements Storage {
  private readonly now: () => number;
  private readonly texts = new Map<
    string,
    StoredTranslation & { owner: string; used: number; from: Provenance }
  >();
  private readonly docs = new Map<
    string,
    { document: DocumentIdentity; opened: number; versions: Version[] }
  >();
  private readonly terms = new Map<string, Map<string, string>>();
  private order = 0;
  private readonly requests: Request[] = [];

  constructor(now = Date.now) {
    this.now = now;
  }

  async close() {
    this.docs.clear();
    this.terms.clear();
    this.texts.clear();
    this.requests.length = 0;
  }

  async translations(keys: Iterable<string>) {
    const found = new Map<string, string>();
    for (const key of keys) {
      const entry = this.texts.get(key);
      if (entry) {
        if (this.now() - entry.used > DAY) entry.used = this.now();
        found.set(key, entry.translation);
      }
    }
    return found;
  }

  async wikiDigest(key: string) {
    return this.texts.get(key)?.from.wikiDigest;
  }
  private scope(s: TermScope) {
    return JSON.stringify([s.owner, s.library, s.targetLang, s.prompts]);
  }
  async chosenTerms(s: TermScope) {
    return new Map(this.terms.get(this.scope(s)));
  }
  async saveTerms(s: TermScope, entries: ReadonlyMap<string, string>) {
    const id = this.scope(s);
    const terms = this.terms.get(id) ?? new Map<string, string>();
    for (const [term, value] of entries) terms.set(term, value);
    this.terms.set(id, terms);
  }
  async saveTranslation(owner: string, entry: StoredTranslation, from: Provenance) {
    this.texts.set(entry.key, { ...entry, owner, used: this.now(), from: { ...from } });
  }

  private id(d: DocumentIdentity) {
    return JSON.stringify([d.owner, d.library, d.path, d.targetLang]);
  }

  async saveVersion(document: DocumentIdentity, v: VersionInput) {
    const id = this.id(document),
      opened = this.now();
    const versions = this.docs.get(id)?.versions ?? [];
    const old = versions.find((x) => x.lineage === v.lineage && x.digest === v.digest);
    if (old) {
      old.seen = opened;
      old.revision = Math.max(old.revision, v.revision);
    } else
      versions.unshift({
        ...v,
        seen: opened,
        order: ++this.order,
        units: v.units.map(({ key, kind, source }) => ({ key, kind, source })),
      });
    const ordered = versions.toSorted((a, b) => b.revision - a.revision || b.order - a.order);
    let count = 0;
    this.docs.set(id, {
      document: { ...document },
      opened,
      versions: ordered.filter((x) => x.lineage !== v.lineage || ++count <= 2),
    });
  }

  async baseFor(document: DocumentIdentity, v: VersionInput): Promise<BaseVersion | undefined> {
    const keys = new Set(v.units.map((u) => u.key));
    let best: Version | undefined,
      score = 0;
    for (const x of this.docs.get(this.id(document))?.versions ?? []) {
      if (x.digest === v.digest) continue;
      if (x.lineage === v.lineage) {
        if (x.revision <= v.revision)
          return { trusted: true, units: x.units.map((u) => ({ ...u })) };
        continue;
      }
      const shared = x.units.filter((u) => keys.has(u.key)).length;
      if (shared > score) {
        best = x;
        score = shared;
      }
    }
    return best && { trusted: false, units: best.units.map((u) => ({ ...u })) };
  }

  private orphans() {
    const used = new Set<string>();
    for (const { versions } of this.docs.values())
      for (const v of versions) for (const u of v.units) used.add(u.key);
    return [...this.texts.values()].filter((t) => !used.has(t.key));
  }

  async erase(owner: string, library: string) {
    for (const key of this.terms.keys()) {
      const [o, l] = JSON.parse(key);
      if (o === owner && l === library) this.terms.delete(key);
    }
    for (const [id, { document: d }] of this.docs)
      if (d.owner === owner && d.library === library) this.docs.delete(id);
    for (const t of this.orphans()) if (t.owner === owner) this.texts.delete(t.key);
    return true;
  }

  private totals(account: string) {
    const now = this.now(),
      date = new Date(now);
    const month = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
    let dayUsd = 0,
      monthUsd = 0;
    for (const r of this.requests)
      if (r.account === account) {
        if (r.startedAt >= month) monthUsd += r.usd;
        if (r.startedAt >= now - (now % DAY)) dayUsd += r.usd;
      }
    return { dayUsd, monthUsd };
  }

  async spent(account: string) {
    return this.totals(account);
  }

  async startAttempt(a: Attempt, limits: Limits) {
    const { dayUsd, monthUsd } = this.totals(a.account);
    if (dayUsd + a.reservedUsd > limits.dailyUsd || monthUsd + a.reservedUsd > limits.monthlyUsd)
      return null;
    const id = this.requests.length + 1;
    this.requests.push({
      id,
      account: a.account,
      client: a.owner.split("/", 1)[0]!,
      model: a.model,
      units: a.units,
      state: "running",
      usd: a.reservedUsd,
      startedAt: this.now(),
      finishedAt: null,
      input: 0,
      output: 0,
    });
    return id;
  }

  async settleAttempt(id: number, usage: Usage, usd: number) {
    Object.assign(this.requests[id - 1]!, {
      state: "settled",
      usd,
      input: usage.input,
      output: usage.output,
      finishedAt: this.now(),
    });
  }

  async abandonAttempt(id: number, started: boolean) {
    const r = this.requests[id - 1]!;
    r.state = started ? "lost" : "refused";
    if (!started) r.usd = 0;
    r.finishedAt = this.now();
  }

  async usage(account: string, days: number, newest: number) {
    const now = this.now(),
      since = now - (now % DAY) - (days - 1) * DAY;
    const groups = new Map<string, UsageDay>(),
      recent: UsageRequest[] = [];
    for (const { account: name, input, output, ...r } of this.requests) {
      if (name !== account || r.startedAt < since) continue;
      recent.push(r);
      if (r.state === "refused") continue;
      const day = new Date(r.startedAt).toISOString().slice(0, 10);
      const g = groups.get(day) ?? {
        day,
        requests: 0,
        lost: 0,
        units: 0,
        usd: 0,
        tokensInput: 0,
        tokensOutput: 0,
      };
      g.requests++;
      g.lost += Number(r.state === "lost");
      g.units += r.units;
      g.usd += r.usd;
      g.tokensInput += input;
      g.tokensOutput += output;
      groups.set(day, g);
    }
    return {
      days: [...groups.values()].toSorted((a, b) => a.day.localeCompare(b.day)),
      recent: recent.toReversed().slice(0, newest),
    };
  }

  private bytes() {
    return new TextEncoder().encode(
      JSON.stringify([
        [...this.docs.values()],
        [...this.texts.values()],
        this.requests,
        [...this.terms].map(([id, t]) => [id, [...t]]),
      ]),
    ).length;
  }

  async sizeBytes() {
    return this.bytes();
  }

  async collect(cap: number, busy: ReadonlySet<string> = new Set()) {
    const now = this.now();
    for (const [id, d] of this.docs) {
      d.versions = d.versions.filter((v) => v.seen >= now - 90 * DAY);
      if (d.opened < now - 180 * DAY) this.docs.delete(id);
    }
    for (const t of this.orphans()) if (t.used < now - 90 * DAY) this.texts.delete(t.key);
    if (this.bytes() <= cap * 0.9) return true;
    const drain = () => {
      let size = this.bytes();
      for (const t of this.orphans().toSorted((a, b) => a.used - b.used)) {
        if (size <= cap * 0.8) break;
        size -= new TextEncoder().encode(JSON.stringify(t)).length + 1;
        this.texts.delete(t.key);
      }
    };
    drain();
    for (const [id, d] of [...this.docs].toSorted((a, b) => a[1].opened - b[1].opened)) {
      if (this.bytes() <= cap * 0.8) break;
      if (busy.has(d.document.library + "\0" + d.document.path)) continue;
      this.docs.delete(id);
      drain();
    }
    return this.bytes() <= cap;
  }
}
