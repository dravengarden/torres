import { DatabaseSync, type StatementSync } from "node:sqlite";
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
const SQLITE_BUSY = 5;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS translations (
  key TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  source TEXT NOT NULL,
  translation TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  effort TEXT NOT NULL,
  prompt_version INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  used_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS translation_wikis (
 key TEXT PRIMARY KEY REFERENCES translations(key) ON DELETE CASCADE,
 digest TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS chosen_terms (
 owner TEXT NOT NULL, library TEXT NOT NULL, target TEXT NOT NULL, prompts TEXT NOT NULL,
 term TEXT NOT NULL, translation TEXT NOT NULL,
 PRIMARY KEY(owner,library,target,prompts,term)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS translations_used ON translations (used_at);
CREATE TABLE IF NOT EXISTS documents (
  id INTEGER PRIMARY KEY,
  owner TEXT NOT NULL,
  library TEXT NOT NULL,
  path TEXT NOT NULL,
  target_lang TEXT NOT NULL,
  opened_at INTEGER NOT NULL,
  UNIQUE (owner, library, path, target_lang)
) STRICT;
CREATE TABLE IF NOT EXISTS versions (
  id INTEGER PRIMARY KEY,
  document_id INTEGER NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  lineage TEXT NOT NULL,
  revision INTEGER NOT NULL,
  digest TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  UNIQUE (document_id, lineage, digest)
) STRICT;
CREATE TABLE IF NOT EXISTS version_units (
  version_id INTEGER NOT NULL REFERENCES versions (id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  key TEXT NOT NULL,
  kind TEXT NOT NULL,
  source TEXT NOT NULL,
  PRIMARY KEY (version_id, position)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS version_units_key ON version_units (key);
CREATE TABLE IF NOT EXISTS attempts (
  id INTEGER PRIMARY KEY,
  owner TEXT NOT NULL,
  account TEXT NOT NULL,
  model TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('running', 'settled', 'unknown', 'not_started')),
  units INTEGER NOT NULL,
  reserved_usd REAL NOT NULL,
  usd REAL,
  input INTEGER,
  cached_input INTEGER,
  output INTEGER,
  reasoning INTEGER,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS attempts_account ON attempts (account, started_at);
`;

const startOfMonth = (now: number) => {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
};

export class Store implements Storage {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private readonly now: () => number;

  constructor(path: string, now: () => number = Date.now) {
    this.now = now;
    this.db = new DatabaseSync(path, { timeout: 5_000 });
    this.db.exec(
      "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;" +
        // Deleted text is overwritten, so `erase` also covers what `collect` removed before.
        "PRAGMA secure_delete = ON;",
    );
    this.db.exec(SCHEMA);
    // The process that ran these is gone. Their cost is not known, so the
    // reservation keeps counting, and nothing repeats them by itself.
    this.sql("UPDATE attempts SET state = 'unknown', finished_at = ? WHERE state = 'running'").run(
      this.now(),
    );
  }

  async close() {
    this.db.close();
  }

  private sql(text: string): StatementSync {
    let statement = this.statements.get(text);
    if (!statement) this.statements.set(text, (statement = this.db.prepare(text)));
    return statement;
  }

  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async translations(keys: Iterable<string>): Promise<Map<string, string>> {
    const now = this.now();
    const found = new Map<string, string>();
    const read = this.sql("SELECT translation, used_at FROM translations WHERE key = ?");
    // One write a day per entry is precise enough for eviction.
    const touch = this.sql("UPDATE translations SET used_at = ? WHERE key = ?");
    this.transaction(() => {
      for (const key of new Set(keys)) {
        const row = read.get(key);
        if (!row) continue;
        found.set(key, String(row.translation));
        if (now - Number(row.used_at) > DAY) touch.run(now, key);
      }
    });
    return found;
  }

  async wikiDigest(key: string) {
    return this.sql("SELECT digest FROM translation_wikis WHERE key=?").get(key)?.digest as
      | string
      | undefined;
  }
  async chosenTerms(s: TermScope) {
    return new Map(
      this.sql(
        "SELECT term,translation FROM chosen_terms WHERE owner=? AND library=? AND target=? AND prompts=?",
      )
        .all(s.owner, s.library, s.targetLang, s.prompts)
        .map((row) => [String(row.term), String(row.translation)]),
    );
  }
  async saveTerms(s: TermScope, entries: ReadonlyMap<string, string>) {
    this.transaction(() => {
      const insert = this.sql("INSERT OR REPLACE INTO chosen_terms VALUES (?,?,?,?,?,?)");
      for (const [term, value] of entries)
        insert.run(s.owner, s.library, s.targetLang, s.prompts, term, value);
    });
  }

  async saveTranslation(owner: string, entry: StoredTranslation, from: Provenance) {
    const now = this.now();
    this.transaction(() => {
      this.sql(
        `INSERT INTO translations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET translation = excluded.translation,
         provider = excluded.provider, model = excluded.model, effort = excluded.effort,
         prompt_version = excluded.prompt_version, created_at = excluded.created_at,
         used_at = excluded.used_at`,
      ).run(
        entry.key,
        owner,
        entry.source,
        entry.translation,
        from.provider,
        from.model,
        from.effort,
        from.promptVersion,
        now,
        now,
      );
      if (from.wikiDigest)
        this.sql("INSERT OR REPLACE INTO translation_wikis VALUES (?,?)").run(
          entry.key,
          from.wikiDigest,
        );
      else this.sql("DELETE FROM translation_wikis WHERE key=?").run(entry.key);
    });
  }

  /** The best earlier version to translate against: the same lineage's newest
   * other revision, else the version of the document that shares most units. */
  async baseFor(
    document: DocumentIdentity,
    version: VersionInput,
  ): Promise<BaseVersion | undefined> {
    const versions = this.sql(
      `SELECT v.id, v.lineage FROM versions v JOIN documents d ON d.id = v.document_id
       WHERE d.owner = ? AND d.library = ? AND d.path = ? AND d.target_lang = ?
         AND NOT (v.lineage = ? AND v.revision > ?) AND v.digest <> ?
       ORDER BY v.lineage = ? DESC, v.revision DESC, v.id DESC`,
    ).all(
      document.owner,
      document.library,
      document.path,
      document.targetLang,
      version.lineage,
      version.revision,
      version.digest,
      version.lineage,
    );
    const units = (id: unknown) =>
      this.sql("SELECT key, kind, source FROM version_units WHERE version_id = ? ORDER BY position")
        .all(Number(id))
        .map((row) => ({
          key: String(row.key),
          kind: String(row.kind),
          source: String(row.source),
        }));
    const [first] = versions;
    if (!first) return undefined;
    if (first.lineage === version.lineage) return { trusted: true, units: units(first.id) };
    const keys = new Set(version.units.map((unit) => unit.key));
    let best: { shared: number; units: BaseVersion["units"] } | undefined;
    for (const row of versions) {
      const candidate = units(row.id);
      const shared = candidate.filter((unit) => keys.has(unit.key)).length;
      if (shared > (best?.shared ?? 0)) best = { shared, units: candidate };
    }
    return best && { trusted: false, units: best.units };
  }

  /** Remembers a version and keeps two per lineage. */
  async saveVersion(document: DocumentIdentity, version: VersionInput) {
    const now = this.now();
    this.transaction(() => {
      const { id } = this.sql(
        `INSERT INTO documents (owner, library, path, target_lang, opened_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET opened_at = excluded.opened_at RETURNING id`,
      ).get(document.owner, document.library, document.path, document.targetLang, now)!;
      const documentId = Number(id);
      const known = this.sql(
        `UPDATE versions SET seen_at = ?, revision = max(revision, ?)
         WHERE document_id = ? AND lineage = ? AND digest = ?`,
      ).run(now, version.revision, documentId, version.lineage, version.digest);
      if (!known.changes) {
        const added = this.sql(
          `INSERT INTO versions (document_id, lineage, revision, digest, seen_at)
           VALUES (?, ?, ?, ?, ?)`,
        ).run(documentId, version.lineage, version.revision, version.digest, now);
        const insert = this.sql("INSERT INTO version_units VALUES (?, ?, ?, ?, ?)");
        version.units.forEach((unit, position) =>
          insert.run(added.lastInsertRowid, position, unit.key, unit.kind, unit.source),
        );
      }
      this.sql(
        `DELETE FROM versions WHERE document_id = ?1 AND lineage = ?2 AND id NOT IN (
           SELECT id FROM versions WHERE document_id = ?1 AND lineage = ?2
           ORDER BY revision DESC, id DESC LIMIT 2)`,
      ).run(documentId, version.lineage);
    });
  }

  /** Deletes an owner's documents in a library, and every translation of the owner
   * that no remaining version uses: nothing links those of older versions to a
   * library. Returns whether the text has also left the write-ahead log, and false
   * when another connection holds the database. */
  async erase(owner: string, library: string): Promise<boolean> {
    try {
      this.transaction(() => {
        this.sql("DELETE FROM chosen_terms WHERE owner=? AND library=?").run(owner, library);
        this.sql("DELETE FROM documents WHERE owner = ? AND library = ?").run(owner, library);
        this.sql(
          `DELETE FROM translations WHERE owner = ?
             AND NOT EXISTS (SELECT 1 FROM version_units u WHERE u.key = translations.key)`,
        ).run(owner);
      });
    } catch (error) {
      if ((error as { errcode?: number }).errcode === SQLITE_BUSY) return false;
      throw error;
    }
    return Number(this.sql("PRAGMA wal_checkpoint(TRUNCATE)").get()!.busy) === 0;
  }

  /** What an account has spent or may still have to pay. */
  async spent(account: string) {
    return this.readSpent(account);
  }

  private readSpent(account: string): { dayUsd: number; monthUsd: number } {
    const now = this.now();
    const since = (start: number) =>
      Number(
        this.sql(
          `SELECT coalesce(sum(coalesce(usd, reserved_usd)), 0) AS usd FROM attempts
           WHERE account = ? AND started_at >= ? AND state <> 'not_started'`,
        ).get(account, start)!.usd,
      );
    return { dayUsd: since(now - (now % DAY)), monthUsd: since(startOfMonth(now)) };
  }

  /** An account's requests by UTC day, and the newest ones. */
  async usage(
    account: string,
    days: number,
    newest: number,
  ): Promise<{ days: UsageDay[]; recent: UsageRequest[] }> {
    const now = this.now();
    const since = now - (now % DAY) - (days - 1) * DAY;
    const byDay = this.sql(
      `SELECT started_at / ${DAY} AS day, count(*) AS requests, sum(state = 'unknown') AS lost,
         sum(units) AS units, sum(coalesce(usd, reserved_usd)) AS usd,
         sum(coalesce(input, 0)) AS input, sum(coalesce(output, 0)) AS output
       FROM attempts WHERE account = ? AND started_at >= ? AND state <> 'not_started'
       GROUP BY 1 ORDER BY 1`,
    ).all(account, since);
    const recent = this.sql(
      `SELECT * FROM attempts WHERE account = ? AND started_at >= ? ORDER BY id DESC LIMIT ?`,
    ).all(account, since, newest);
    const states: Record<string, UsageRequest["state"]> = {
      running: "running",
      settled: "settled",
      unknown: "lost",
      not_started: "refused",
    };
    return {
      days: byDay.map((row) => ({
        day: new Date(Number(row.day) * DAY).toISOString().slice(0, 10),
        requests: Number(row.requests),
        lost: Number(row.lost),
        units: Number(row.units),
        usd: Number(row.usd),
        tokensInput: Number(row.input),
        tokensOutput: Number(row.output),
      })),
      recent: recent.map((row) => {
        const state = states[String(row.state)]!;
        return {
          id: Number(row.id),
          client: String(row.owner).split("/", 1)[0]!,
          model: String(row.model),
          state,
          units: Number(row.units),
          usd: state === "refused" ? 0 : Number(row.usd ?? row.reserved_usd),
          startedAt: Number(row.started_at),
          finishedAt: row.finished_at === null ? null : Number(row.finished_at),
        };
      }),
    };
  }

  /** Reserves the worst case before the call, or returns null at a limit. */
  async startAttempt(attempt: Attempt, limits: Limits): Promise<number | null> {
    return this.transaction(() => {
      const { dayUsd, monthUsd } = this.readSpent(attempt.account);
      if (
        dayUsd + attempt.reservedUsd > limits.dailyUsd ||
        monthUsd + attempt.reservedUsd > limits.monthlyUsd
      )
        return null;
      const added = this.sql(
        `INSERT INTO attempts (owner, account, model, state, units, reserved_usd, started_at)
         VALUES (?, ?, ?, 'running', ?, ?, ?)`,
      ).run(
        attempt.owner,
        attempt.account,
        attempt.model,
        attempt.units,
        attempt.reservedUsd,
        this.now(),
      );
      return Number(added.lastInsertRowid);
    });
  }

  async settleAttempt(id: number, usage: Usage, usd: number) {
    this.sql(
      `UPDATE attempts SET state = 'settled', usd = ?, input = ?, cached_input = ?, output = ?,
         reasoning = ?, finished_at = ? WHERE id = ?`,
    ).run(usd, usage.input, usage.cachedInput, usage.output, usage.reasoning, this.now(), id);
  }

  /** Ends an attempt without reported usage. It counts in full, unless the
   * provider certainly did no work. */
  async abandonAttempt(id: number, started: boolean) {
    this.sql("UPDATE attempts SET state = ?, finished_at = ? WHERE id = ?").run(
      started ? "unknown" : "not_started",
      this.now(),
      id,
    );
  }

  async sizeBytes() {
    return this.readSizeBytes();
  }

  private readSizeBytes(): number {
    const pragma = (name: string) => Number(Object.values(this.sql(`PRAGMA ${name}`).get()!)[0]);
    return (pragma("page_count") - pragma("freelist_count")) * pragma("page_size");
  }

  /** Forgets what nobody has used for long, then, above 90% of the cap, the
   * least recently used until 80%. `busy` documents (`library\0path`) stay.
   * Returns whether the cap holds. */
  async collect(capBytes: number, busy: ReadonlySet<string> = new Set()): Promise<boolean> {
    const now = this.now();
    this.transaction(() => {
      this.sql("DELETE FROM versions WHERE seen_at < ?").run(now - 90 * DAY);
      this.sql("DELETE FROM documents WHERE opened_at < ?").run(now - 180 * DAY);
    });
    const unreferenced = this.sql(
      `DELETE FROM translations WHERE key IN (
         SELECT key FROM translations t WHERE used_at < ?
           AND NOT EXISTS (SELECT 1 FROM version_units u WHERE u.key = t.key)
         ORDER BY used_at LIMIT ?)`,
    );
    while (unreferenced.run(now - 90 * DAY, 1_000).changes);
    if (this.readSizeBytes() <= capBytes * 0.9) return true;
    const low = capBytes * 0.8;
    const drain = () => {
      while (this.readSizeBytes() > low && unreferenced.run(now + 1, 500).changes);
    };
    drain();
    const oldest = this.sql("SELECT id, library, path FROM documents ORDER BY opened_at").all();
    for (const row of oldest) {
      if (this.readSizeBytes() <= low) break;
      if (busy.has(`${row.library}\0${row.path}`)) continue;
      this.sql("DELETE FROM documents WHERE id = ?").run(Number(row.id));
      drain();
    }
    return this.readSizeBytes() <= capBytes;
  }
}
