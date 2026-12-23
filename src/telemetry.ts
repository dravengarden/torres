import type { DegradedReason, Submission } from "./api.ts";
import type { Effort, FailureCode, Usage } from "./provider.ts";

/** What the service reports about its work. Never document text, a path or a user. */
export type Observation =
  | {
      type: "document";
      owner: string;
      mode: Submission["mode"];
      units: number;
      /** Units whose translation was already stored. */
      cached: number;
      durationMs: number;
    }
  | {
      type: "request";
      owner: string;
      model: string;
      effort: Effort;
      outcome: "ok" | FailureCode;
      units: number;
      verified: number;
      /** Why each unverified unit was rejected. */
      rejected: readonly string[];
      durationMs: number;
      firstTextMs: number | null;
      usage: Usage | null;
      /** What counts against the limits: the reservation when the usage is unknown. */
      usd: number;
    }
  | { type: "degraded"; reason: DegradedReason | null };

type Attributes = Record<string, string | number>;

/** Current values that nobody has to report as they change. */
export interface Gauges {
  dayUsd: number;
  monthUsd: number;
  dailyLimitUsd: number;
  monthlyLimitUsd: number;
  databaseBytes: number;
  documents: number;
  readers: number;
}

const FLUSH_MS = 2_000;
const MAX_QUEUED = 2_000;
const BATCH = 200;
const INFO = 9;
const WARN = 13;
const SECONDS = [0.5, 1, 2, 3, 5, 10, 20, 30, 60, 120];

/** Client name of an owner. User IDs stay out of telemetry. */
const clientOf = (owner: string) => owner.split("/", 1)[0]!;
/** The kind of a rejection. What follows the colon quotes the document. */
const kindOf = (reason: string) => reason.split(":", 1)[0]!;

class Counters {
  private readonly values = new Map<string, number>();
  add(name: string, labels: Attributes, value = 1) {
    const key = name + labelled(labels);
    this.values.set(key, (this.values.get(key) ?? 0) + value);
  }
  lines(name: string): string[] {
    const own = [...this.values].filter(([key]) => key === name || key.startsWith(`${name}{`));
    return own.map(([key, value]) => `${key} ${value}`);
  }
}

class Histogram {
  private readonly buckets = SECONDS.map(() => 0);
  private sum = 0;
  private count = 0;
  add(ms: number) {
    const seconds = ms / 1_000;
    this.sum += seconds;
    this.count++;
    SECONDS.forEach((bound, i) => {
      if (seconds <= bound) this.buckets[i]!++;
    });
  }
  lines(name: string): string[] {
    return [
      ...SECONDS.map((bound, i) => `${name}_bucket{le="${bound}"} ${this.buckets[i]}`),
      `${name}_bucket{le="+Inf"} ${this.count}`,
      `${name}_sum ${this.sum}`,
      `${name}_count ${this.count}`,
    ];
  }
}

function labelled(labels: Attributes): string {
  const pairs = Object.entries(labels).map(
    ([name, value]) => `${name}="${String(value).replace(/[\\"\n]/g, "_")}"`,
  );
  return pairs.length ? `{${pairs.join(",")}}` : "";
}

const metric = (type: string, name: string, help: string, lines: readonly string[]) =>
  lines.length ? [`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...lines] : [];

/** Counts for a Prometheus scrape and, with an endpoint, structured log records over
 * OTLP/HTTP. Records wait in memory while the collector is away; the oldest go first. */
export class Telemetry {
  private readonly endpoint: string | null;
  private readonly fetch: typeof fetch;
  private readonly counters = new Counters();
  private readonly duration = new Histogram();
  private readonly firstText = new Histogram();
  private degraded: DegradedReason | null = null;
  private queue: object[] = [];
  private sending: Promise<void> | undefined;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(endpoint: string | null, send: typeof fetch = fetch) {
    this.endpoint = endpoint;
    this.fetch = send;
    this.timer = setInterval(() => void this.flush(), FLUSH_MS);
    this.timer.unref();
  }

  readonly observe = (seen: Observation) => {
    if (seen.type === "document") {
      const { mode, units, cached, durationMs } = seen;
      const client = clientOf(seen.owner);
      this.counters.add("torres_documents_total", { client, mode });
      this.counters.add("torres_units_total", { result: "cached" }, cached);
      this.record("document.opened", INFO, {
        client,
        mode,
        units,
        units_cached: cached,
        duration_ms: durationMs,
      });
    } else if (seen.type === "request") this.request(seen);
    else {
      this.degraded = seen.reason;
      this.record(
        seen.reason ? "translation.stopped" : "translation.resumed",
        seen.reason ? WARN : INFO,
        seen.reason ? { reason: seen.reason } : {},
      );
    }
  };

  private request(seen: Extract<Observation, { type: "request" }>) {
    const { model, effort, outcome, units, verified, usage, usd } = seen;
    const client = clientOf(seen.owner);
    this.counters.add("torres_requests_total", { model, outcome });
    this.counters.add("torres_cost_usd_total", { model }, usd);
    this.counters.add("torres_units_total", { result: "verified" }, verified);
    this.duration.add(seen.durationMs);
    if (seen.firstTextMs !== null) this.firstText.add(seen.firstTextMs);
    if (usage)
      for (const [kind, tokens] of Object.entries(usage))
        this.counters.add("torres_tokens_total", { model, kind }, tokens);
    this.record("translation.request", outcome === "ok" ? INFO : WARN, {
      client,
      model,
      effort,
      outcome,
      units,
      units_verified: verified,
      units_rejected: seen.rejected.length,
      duration_ms: seen.durationMs,
      ...(seen.firstTextMs === null ? {} : { first_text_ms: seen.firstTextMs }),
      // Whole numbers, so that sums stay exact.
      cost_microusd: Math.round(usd * 1e6),
      ...(usage
        ? {
            tokens_input: usage.input,
            tokens_cached_input: usage.cachedInput,
            tokens_output: usage.output,
            tokens_reasoning: usage.reasoning,
          }
        : {}),
    });
    const kinds = new Map<string, number>();
    for (const reason of seen.rejected)
      kinds.set(kindOf(reason), (kinds.get(kindOf(reason)) ?? 0) + 1);
    for (const [reason, count] of kinds) {
      this.counters.add("torres_units_total", { result: "rejected" }, count);
      this.counters.add("torres_rejections_total", { reason }, count);
      this.record("translation.rejected", INFO, { client, model, reason, units: count });
    }
  }

  private record(name: string, severityNumber: number, attributes: Attributes) {
    if (!this.endpoint) return;
    if (this.queue.length >= MAX_QUEUED) {
      this.queue.shift();
      this.counters.add("torres_telemetry_dropped_total", {});
    }
    this.queue.push({
      timeUnixNano: `${BigInt(Date.now()) * 1_000_000n}`,
      severityNumber,
      severityText: severityNumber === WARN ? "WARN" : "INFO",
      eventName: name,
      body: { stringValue: name },
      attributes: Object.entries(attributes).map(([key, value]) => ({
        key,
        value:
          typeof value === "string"
            ? { stringValue: value }
            : { intValue: String(Math.round(value)) },
      })),
    });
  }

  /** Sends what is queued. A failure keeps the records for the next time. */
  async flush(): Promise<void> {
    if (this.sending) return this.sending;
    this.sending = this.sendAll().finally(() => {
      this.sending = undefined;
    });
    return this.sending;
  }

  private async sendAll() {
    while (this.endpoint && this.queue.length) {
      const logRecords = this.queue.splice(0, BATCH);
      const service = { key: "service.name", value: { stringValue: "torres" } };
      let retry = true;
      try {
        const response = await this.fetch(new URL("/v1/logs", this.endpoint), {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(3_000),
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            resourceLogs: [{ resource: { attributes: [service] }, scopeLogs: [{ logRecords }] }],
          }),
        });
        void response.body?.cancel();
        if (response.ok) continue;
        retry = response.status === 429 || response.status >= 500;
      } catch {
        // The collector is away.
      }
      if (retry) {
        this.queue = [...logRecords, ...this.queue].slice(-MAX_QUEUED);
        return;
      }
      this.counters.add("torres_telemetry_dropped_total", {}, logRecords.length);
    }
  }

  async close() {
    clearInterval(this.timer);
    await this.sending;
    await this.flush();
  }

  /** The Prometheus text format. */
  metrics(now: Gauges): string {
    const counter = (name: string, help: string) =>
      metric("counter", name, help, this.counters.lines(name));
    const gauge = (name: string, help: string, values: [Attributes, number][]) =>
      metric(
        "gauge",
        name,
        help,
        values.map(([labels, value]) => `${name}${labelled(labels)} ${value}`),
      );
    const reasons: DegradedReason[] = ["authentication", "quota", "budget", "unavailable"];
    return [
      ...counter("torres_documents_total", "Opened documents."),
      ...counter("torres_units_total", "Blocks by result."),
      ...counter("torres_rejections_total", "Translations that failed a check."),
      ...counter("torres_requests_total", "Finished provider requests."),
      ...counter("torres_tokens_total", "Tokens as the provider bills them."),
      ...counter("torres_cost_usd_total", "Cost, with reservations of unknown requests."),
      ...counter("torres_telemetry_dropped_total", "Log records that were not delivered."),
      ...metric(
        "histogram",
        "torres_request_duration_seconds",
        "Time of a provider request.",
        this.duration.lines("torres_request_duration_seconds"),
      ),
      ...metric(
        "histogram",
        "torres_first_text_seconds",
        "Time until the first text of a request.",
        this.firstText.lines("torres_first_text_seconds"),
      ),
      ...gauge("torres_spent_usd", "Spent and reserved in this UTC day or month.", [
        [{ period: "day" }, now.dayUsd],
        [{ period: "month" }, now.monthUsd],
      ]),
      ...gauge("torres_limit_usd", "The limits.", [
        [{ period: "day" }, now.dailyLimitUsd],
        [{ period: "month" }, now.monthlyLimitUsd],
      ]),
      ...gauge(
        "torres_stopped",
        "1 while no new translation starts, by reason.",
        reasons.map((reason) => [{ reason }, this.degraded === reason ? 1 : 0]),
      ),
      ...gauge("torres_open_documents", "Documents in memory.", [[{}, now.documents]]),
      ...gauge("torres_open_streams", "Readers with an open stream.", [[{}, now.readers]]),
      ...gauge("torres_database_bytes", "Used size of the database.", [[{}, now.databaseBytes]]),
      "",
    ].join("\n");
  }
}
