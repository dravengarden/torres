import type { UsageDay, UsageRequest } from "./api.ts";
import type { Usage } from "./provider.ts";

export interface StoredTranslation {
  key: string;
  source: string;
  translation: string;
}

export interface Provenance {
  provider: string;
  model: string;
  effort: string;
  promptVersion: number;
  wikiDigest?: string;
}

export interface DocumentIdentity {
  owner: string;
  library: string;
  path: string;
  targetLang: string;
}

export interface VersionInput {
  /** A line of revisions, such as one worktree. */
  lineage: string;
  /** Sortable within the lineage; an older one never becomes its head. */
  revision: number;
  digest: string;
  units: readonly { key: string; kind: string; source: string }[];
}

export interface BaseVersion {
  /** Whether the reader may see its text: it is an earlier revision of the same
   * lineage, not merely a similar document. */
  trusted: boolean;
  units: { key: string; kind: string; source: string }[];
}

export interface Limits {
  dailyUsd: number;
  monthlyUsd: number;
}

export interface Attempt {
  owner: string;
  account: string;
  model: string;
  units: number;
  reservedUsd: number;
}

export type TermScope = Pick<DocumentIdentity, "owner" | "library" | "targetLang"> & {
  prompts: string;
};

export interface Storage {
  wikiDigest(key: string): Promise<string | undefined>;
  /** An empty value records a skipped or rejected term and produces no hint. */
  chosenTerms(scope: TermScope): Promise<Map<string, string>>;
  saveTerms(scope: TermScope, entries: ReadonlyMap<string, string>): Promise<void>;
  translations(keys: Iterable<string>): Promise<Map<string, string>>;
  saveTranslation(owner: string, entry: StoredTranslation, from: Provenance): Promise<void>;
  baseFor(document: DocumentIdentity, version: VersionInput): Promise<BaseVersion | undefined>;
  saveVersion(document: DocumentIdentity, version: VersionInput): Promise<void>;
  /** False means that deletion needs to be retried. */
  erase(owner: string, library: string): Promise<boolean>;
  /** Check both limits and reserve atomically. Null means over budget. */
  startAttempt(attempt: Attempt, limits: Limits): Promise<number | null>;
  settleAttempt(id: number, usage: Usage, usd: number): Promise<void>;
  /** Release only if the provider certainly did no work. */
  abandonAttempt(id: number, started: boolean): Promise<void>;
  spent(account: string): Promise<{ dayUsd: number; monthUsd: number }>;
  usage(
    account: string,
    days: number,
    newest: number,
  ): Promise<{ days: UsageDay[]; recent: UsageRequest[] }>;
  collect(capBytes: number, busy?: ReadonlySet<string>): Promise<boolean>;
  sizeBytes(): Promise<number>;
  close(): Promise<void>;
}
