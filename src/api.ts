// What the service and its clients exchange. Types only, so that a client needs
// nothing else of the service.
export interface Submission {
  library: string;
  path: string;
  lineage: string;
  revision: number;
  source: string;
  frontmatter?: boolean;
  /** `progressive` finishes the document, `lazy` only what readers focus, and
   * `prefetch` finishes it without a reader, after everyone else. */
  mode: "progressive" | "lazy" | "prefetch";
}

export type UnitStatus = "waiting" | "translating" | "verified" | "unverified" | "failed";

export interface UnitState {
  index: number;
  /** Grows with every retranslation; an older event must be ignored. */
  generation: number;
  status: UnitStatus;
  translation?: string;
  /** Verified text of the source this unit was edited from. */
  previous?: string;
  /** What has arrived of a unit being translated; unchecked. */
  draft?: string;
  reason?: string;
}

export type DegradedReason = "authentication" | "quota" | "budget" | "unavailable";

export type ServiceEvent =
  | { type: "unit"; revision: number; unit: UnitState }
  | { type: "delta"; revision: number; index: number; generation: number; text: string }
  | { type: "degraded"; revision: number; reason: DegradedReason | null }
  /** Nothing that was asked for is outstanding; `complete` when every unit is final. */
  | { type: "idle"; revision: number; complete: boolean };

/** A unit as the plan describes it. Ranges are UTF-16 offsets into the source. */
export interface ClientUnit {
  index: number;
  kind: "heading" | "prose" | "cell";
  from: number;
  to: number;
  /** What starts each further line of the unit, such as a quote or list indent. */
  linePrefix: string;
  /** Equal keys share a translation. */
  key: string;
}

/** Requests to the provider that started on one UTC day. */
export interface UsageDay {
  /** `YYYY-MM-DD`. */
  day: string;
  requests: number;
  /** Requests whose result never arrived; their reservation counts in full. */
  lost: number;
  units: number;
  usd: number;
  tokensInput: number;
  tokensOutput: number;
}

export interface UsageRequest {
  id: number;
  client: string;
  model: string;
  /** `refused` means that the provider did no work and nothing is paid. */
  state: "running" | "settled" | "lost" | "refused";
  units: number;
  usd: number;
  startedAt: number;
  finishedAt: number | null;
}

/** What the service does and spends, over all its clients. Numbers and client names
 * only: never document text, paths or user IDs. */
export interface ServiceUsage {
  now: number;
  model: string;
  effort: string;
  targetLang: string;
  /** Why no new translation starts, or null. */
  stopped: DegradedReason | null;
  limits: { dailyUsd: number; monthlyUsd: number };
  spent: { dayUsd: number; monthUsd: number };
  documents: number;
  readers: number;
  databaseBytes: number;
  /** The last 30 days, oldest first, without days that had no request. */
  days: UsageDay[];
  /** The newest requests, newest first. */
  recent: UsageRequest[];
}
