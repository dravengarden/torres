import { createHash } from "node:crypto";
import {
  candidates,
  choices,
  needsTerms,
  termHints,
  termPrompt,
  type Settlement,
  TERM_PROMPT_VERSION,
} from "./terms.ts";
import type { Wiki } from "./wiki.ts";
import { alignEdits } from "./align.ts";
import type { DegradedReason, ServiceEvent, ServiceUsage, Submission, UnitState } from "./api.ts";
import { type GlossaryEntry, translationKey } from "./key.ts";
import { instructions, PROMPT_VERSION, type Wording } from "./prompt.ts";
import { keywordsChanged } from "./protected.ts";
import {
  costUsd,
  type Effort,
  type FailureCode,
  type Price,
  type Provider,
  ProviderError,
  type Usage,
} from "./provider.ts";
import { estimateTokens, segment, SEGMENTER_VERSION, type Unit } from "./segment.ts";
import type { DocumentIdentity, Limits, Storage } from "./storage.ts";
import type { Observation } from "./telemetry.ts";
import { type BatchUnit, outputCap, translateBatch } from "./translate.ts";

export interface Profile {
  /** Who pays: limits and backoff apply to this name. */
  account: string;
  provider: Provider;
  model: string;
  effort: Effort;
  price: Price;
  limits: Limits;
  concurrency: number;
  targetLang: string;
  notes: string;
  glossary: readonly GlossaryEntry[];
  styleRevision: number | string;
  prompts?: Wording;
  wiki?: Wiki;
  promptCache?: "30m" | "off";
  newTerms?: "first" | "off";
  /** A stream has reader-scoped demand, including prefetch. */
  stream?: boolean;
}

export interface PlanUnit extends Unit {
  key: string;
}

export interface Snapshot {
  id: string;
  revision: number;
  segmenterVersion: number;
  units: UnitState[];
  degraded: DegradedReason | null;
}

interface Focus {
  mode: Submission["mode"];
  seq: number;
  visible: ReadonlySet<number>;
  nearby: ReadonlySet<number>;
}

interface Work {
  unit: PlanUnit;
  state: UnitState;
  previous?: { source: string; translation: string };
  retry?: "batch" | "alone";
}

interface Plan {
  id: string;
  owner: string;
  profile: Profile;
  document: DocumentIdentity;
  mode: Submission["mode"];
  revision: number;
  work: Work[];
  readers: Map<string, Focus>;
  listeners: Map<(event: ServiceEvent) => void, { erased: () => void; storageFailed: () => void }>;
  cacheKey?: string;
  terms?: Settlement;
  dispatched: boolean;
  idle: boolean;
  usedAt: number;
}

type Rejection = Pick<UnitState, "status" | "reason" | "translation">;

interface Account {
  running: number;
  blockedUntil: number;
  failures: number;
  degraded: DegradedReason | null;
}

const FIRST_TOKENS = 300;
const FIRST_UNITS = 3;
const BATCH_TOKENS = 1_000;
const BATCH_UNITS = 64;
const MAX_PLANS = 500;
const BREAKER_FAILURES = 3;
const BREAKER_MS = 60_000;
const REJECTED_MS = 10 * 60_000;
const DAY = 86_400_000;
const USAGE_DAYS = 30;
const USAGE_REQUESTS = 50;
export const MAX_SOURCE_BYTES = 4 * 1024 * 1024;

const fresh = (work: Work) => !work.state.generation && !work.retry;

export class TranslationService {
  private readonly store: Storage;
  private readonly now: () => number;
  private readonly plans = new Map<string, Plan>();
  private readonly accounts = new Map<string, Account>();
  /** Units being translated, by route and key, so that two readers pay once. */
  private readonly flights = new Map<string, Set<{ plan: Plan; work: Work }>>();
  /** Units that failed every try. An edit elsewhere in the document must not
   * pay for them again right away. */
  private readonly rejected = new Map<string, { owner: string; until: number; state: Rejection }>();
  private readonly running = new Set<Promise<unknown>>();
  private readonly claimed = new Map<Work, number>();
  private readonly preparing = new Set<Account>();
  private readonly settling = new Set<string>();
  private readonly warming = new Set<string>();
  private readonly warmUntil = new Map<string, number>();
  private writes = Promise.resolve();

  private wake: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  private readonly observe: (seen: Observation) => void;

  constructor(
    store: Storage,
    now: () => number = Date.now,
    observe: (seen: Observation) => void = () => {},
  ) {
    this.store = store;
    this.now = now;
    this.observe = observe;
  }

  private track<T>(task: Promise<T>): Promise<T> {
    this.running.add(task);
    const done = () => this.running.delete(task);
    void task.then(done, done);
    return task;
  }

  // Order plan publication, saves and deletion. Never hold this queue across a provider call.
  private ordered<T>(action: () => Promise<T>): Promise<T> {
    const task = this.writes.then(action);
    this.writes = task.then(
      () => {},
      () => {},
    );
    return this.track(task);
  }

  private units(owner: string, profile: Profile, input: Submission): PlanUnit[] {
    return segment(input.source, {
      frontmatter: input.frontmatter ?? true,
    }).map((unit) => ({
      ...unit,
      key: translationKey({
        owner,
        unit,
        targetLang: profile.targetLang,
        glossary: profile.wiki?.terms ?? profile.glossary,
        styleRevision: profile.styleRevision,
      }),
    }));
  }

  /** Cache only. No version, plan or scheduling side effects. */
  lookup(owner: string, profile: Profile, input: Submission) {
    if (this.closed) return Promise.reject(new Error("Service closed"));
    return this.ordered(async () => {
      const plan = this.units(owner, profile, input);
      const stored = await this.store.translations(plan.map((unit) => unit.key));
      return { plan, stored };
    });
  }

  /** The same submission always joins the same plan, so repeating it after a
   * lost response neither restarts nor pays for anything twice. */
  submit(owner: string, profile: Profile, input: Submission) {
    if (this.closed) return Promise.reject(new Error("Service closed"));
    return this.ordered(() => this.open(owner, profile, input));
  }

  private async open(
    owner: string,
    profile: Profile,
    input: Submission,
  ): Promise<Snapshot & { plan: PlanUnit[] }> {
    const digest = createHash("sha256").update(input.source).digest("hex");
    const id = createHash("sha256")
      .update(
        JSON.stringify([
          owner,
          input.library,
          input.path,
          input.lineage,
          digest,
          input.frontmatter ?? true,
          profile.targetLang,
          profile.styleRevision,
          profile.glossary,
          SEGMENTER_VERSION,
          ...(profile.prompts ? [profile.prompts] : []),
          ...(profile.stream ? [profile.wiki?.digest, profile.newTerms, profile.promptCache] : []),
        ]),
      )
      .digest("hex")
      .slice(0, 32);
    const known = this.plans.get(id);
    if (known) {
      known.profile = profile;
      known.usedAt = this.now();
      if (known.mode === "prefetch" || input.mode === "progressive")
        known.mode = input.mode === "prefetch" ? known.mode : input.mode;
      this.schedule();
      return { ...this.snapshot(known), plan: known.work.map((work) => work.unit) };
    }
    const started = this.now();
    const units = this.units(owner, profile, input);
    const document = {
      owner,
      library: input.library,
      path: input.path,
      targetLang: profile.prompts
        ? JSON.stringify([profile.targetLang, profile.styleRevision])
        : profile.targetLang,
    };
    const version = { lineage: input.lineage, revision: input.revision, digest, units };
    const base = await this.store.baseFor(document, version);
    const edits = base ? alignEdits(base.units, units) : new Map<number, number>();
    const stored = await this.store.translations([
      ...units.map((unit) => unit.key),
      ...[...edits.values()].map((at) => base!.units[at]!.key),
    ]);
    const work = units.map((unit, index): Work => {
      const translation = stored.get(unit.key);
      if (translation !== undefined)
        return {
          unit,
          state: { index, generation: 0, status: "verified", translation },
        };
      const old = edits.has(index) ? base!.units[edits.get(index)!]! : undefined;
      const before = old && stored.get(old.key);
      if (!old || before === undefined)
        return { unit, state: { index, generation: 0, status: "waiting" } };
      // Old text may stand in only for the reader's own earlier revision, and
      // never when the obligation itself changed.
      const showable = base!.trusted && !keywordsChanged(old.source, unit.source);
      return {
        unit,
        previous: { source: old.source, translation: before },
        state: {
          index,
          generation: 0,
          status: "waiting",
          ...(showable ? { previous: before } : {}),
        },
      };
    });
    await this.store.saveVersion(document, version);
    const plan: Plan = {
      id,
      owner,
      profile,
      document,
      mode: input.mode,
      revision: 0,
      work,
      readers: new Map(),
      listeners: new Map(),
      dispatched: false,
      idle: false,
      usedAt: this.now(),
    };
    if (profile.promptCache === "30m") {
      const prefix = instructions(profile);
      if (estimateTokens(prefix) >= 1024)
        plan.cacheKey = createHash("sha256")
          .update(JSON.stringify([profile.account, profile.model, prefix]))
          .digest("hex");
    }
    if (profile.newTerms === "first") {
      const scope = {
        owner,
        library: input.library,
        targetLang: profile.targetLang,
        prompts: createHash("sha256")
          .update(JSON.stringify([profile.styleRevision, profile.prompts, TERM_PROMPT_VERSION]))
          .digest("hex"),
      };
      const chosen = await this.store.chosenTerms(scope).catch(() => undefined);
      const missing = work.filter((w) => w.state.status === "waiting").map((w) => w.unit.source);
      if (chosen)
        plan.terms = { scope, chosen, pending: candidates(missing, profile.wiki, chosen) };
    }
    this.plans.set(id, plan);
    this.account(profile);
    this.forgetPlans();
    this.observe({
      type: "document",
      owner,
      mode: input.mode,
      units: units.length,
      cached: work.filter(({ state }) => state.status === "verified").length,
      durationMs: this.now() - started,
    });
    this.schedule();
    return { ...this.snapshot(plan), plan: units };
  }

  private find(owner: string, id: string): Plan | undefined {
    const plan = this.plans.get(id);
    return plan?.owner === owner ? plan : undefined;
  }

  /** Subscribes and reads the state in one step, so no event is lost between. */
  subscribe(
    owner: string,
    id: string,
    listener: (event: ServiceEvent) => void,
    erased: () => void = () => {},
    storageFailed: () => void = () => {},
  ): { snapshot: Snapshot; current: () => Snapshot; unsubscribe: () => void } | undefined {
    const plan = this.find(owner, id);
    if (!plan) return undefined;
    plan.listeners.set(listener, { erased, storageFailed });
    return {
      snapshot: this.snapshot(plan),
      current: () => this.snapshot(plan),
      unsubscribe: () => plan.listeners.delete(listener),
    };
  }

  /** Replaces what one reader looks at. False when the plan is forgotten. */
  focus(
    owner: string,
    id: string,
    reader: string,
    focus: {
      mode?: Submission["mode"];
      seq: number;
      visible: readonly number[];
      nearby: readonly number[];
    },
  ): boolean {
    const plan = this.find(owner, id);
    if (!plan) return false;
    const current = plan.readers.get(reader);
    if (current && focus.seq <= current.seq) return true;
    plan.readers.set(reader, {
      mode: focus.mode ?? plan.mode,
      seq: focus.seq,
      visible: new Set(focus.visible),
      nearby: new Set(focus.nearby),
    });
    plan.usedAt = this.now();
    plan.idle = false;
    this.schedule();
    return true;
  }

  leave(owner: string, id: string, reader: string) {
    const plan = this.find(owner, id);
    plan?.readers.delete(reader);
    if (plan?.profile.stream && this.wake && !plan.readers.size) this.wakeLater();
  }

  /** Forgets an owner's library, in memory and in the store. A reply in progress is
   * still paid for, but only kept for the owner's other documents. Returns false
   * while a copy may be left on disk; calling again finishes the work.
   * A listener must not call it. */
  erase(owner: string, library: string) {
    if (this.closed) return Promise.reject(new Error("Service closed"));
    return this.ordered(() => this.remove(owner, library));
  }

  private remove(owner: string, library: string) {
    for (const plan of this.plans.values()) {
      if (plan.owner !== owner || plan.document.library !== library) continue;
      this.plans.delete(plan.id);
      for (const [key, members] of this.flights) {
        for (const member of members) if (member.plan === plan) members.delete(member);
        if (!members.size) this.flights.delete(key);
      }
      for (const { erased } of plan.listeners.values()) erased();
    }
    for (const [key, entry] of this.rejected) if (entry.owner === owner) this.rejected.delete(key);
    return this.store.erase(owner, library);
  }

  /** An explicit request also ends a pause after a failure. */
  retranslate(owner: string, id: string, indexes: readonly number[]): boolean {
    const plan = this.find(owner, id);
    if (!plan) return false;
    const account = this.account(plan.profile);
    account.blockedUntil = 0;
    account.failures = 0;
    this.setDegraded(plan.profile.account, null);
    for (const index of new Set(indexes)) {
      const work = plan.work[index];
      if (!work || work.state.status === "translating") continue;
      delete work.retry;
      delete work.previous;
      this.update(plan, work, { status: "waiting" }, true);
    }
    plan.idle = false;
    this.schedule();
    return true;
  }

  /** Stops new requests and waits for the running ones to settle. */
  async close() {
    this.closed = true;
    if (this.wake) clearTimeout(this.wake);
    while (this.running.size) await Promise.allSettled(this.running);
  }

  /** Documents in memory and readers with an open stream. */
  load(): { documents: number; readers: number } {
    const plans = [...this.plans.values()];
    return {
      documents: plans.length,
      readers: plans.reduce((sum, plan) => sum + plan.listeners.size, 0),
    };
  }

  usage(profile: Profile) {
    if (this.closed) return Promise.reject(new Error("Service closed"));
    return this.track(this.readUsage(profile));
  }

  private async readUsage(profile: Profile): Promise<ServiceUsage> {
    const { account, model, effort, targetLang, limits } = profile;
    return {
      now: this.now(),
      model,
      effort,
      targetLang,
      stopped: this.accounts.get(account)?.degraded ?? null,
      limits,
      spent: await this.store.spent(account),
      ...this.load(),
      databaseBytes: await this.store.sizeBytes(),
      ...(await this.store.usage(account, USAGE_DAYS, USAGE_REQUESTS)),
    };
  }

  busyDocuments(): Set<string> {
    const open = [...this.plans.values()].filter((plan) => plan.listeners.size);
    return new Set(open.map(({ document }) => `${document.library}\0${document.path}`));
  }

  private snapshot(plan: Plan): Snapshot {
    return {
      id: plan.id,
      revision: plan.revision,
      segmenterVersion: SEGMENTER_VERSION,
      units: plan.work.map((work) => ({ ...work.state })),
      degraded: this.account(plan.profile).degraded,
    };
  }

  // Storage errors are local to the caller. They are not new wire events.
  private storageFailed(plan: Plan) {
    for (const listener of plan.listeners.values()) listener.storageFailed();
  }

  private emit(plan: Plan, event: ServiceEvent) {
    for (const listener of plan.listeners.keys()) listener(event);
  }

  private update(
    plan: Plan,
    work: Work,
    next: Pick<UnitState, "status"> & Partial<UnitState>,
    restart = false,
  ) {
    const { index, generation, previous } = work.state;
    const waiting = next.status === "waiting" || next.status === "translating";
    work.state = {
      ...(waiting && previous !== undefined ? { previous } : {}),
      ...next,
      index,
      generation: restart ? generation + 1 : generation,
    };
    this.emit(plan, { type: "unit", revision: ++plan.revision, unit: { ...work.state } });
  }

  private account(profile: Profile): Account {
    let account = this.accounts.get(profile.account);
    if (!account) {
      account = { running: 0, blockedUntil: 0, failures: 0, degraded: null };
      this.accounts.set(profile.account, account);
    }
    return account;
  }

  private setDegraded(name: string, reason: DegradedReason | null) {
    const account = this.accounts.get(name);
    if (!account || account.degraded === reason) return;
    account.degraded = reason;
    this.observe({ type: "degraded", reason });
    for (const plan of this.plans.values())
      if (plan.profile.account === name)
        this.emit(plan, { type: "degraded", revision: ++plan.revision, reason });
  }

  private forgetPlans() {
    if (this.plans.size <= MAX_PLANS) return;
    const quiet = [...this.plans.values()]
      .filter((plan) => !plan.listeners.size && !plan.readers.size)
      .filter(
        (plan) =>
          !plan.work.some((work) => this.claimed.has(work) || work.state.status === "translating"),
      )
      .toSorted((a, b) => a.usedAt - b.usedAt);
    for (const plan of quiet.slice(0, this.plans.size - MAX_PLANS)) this.plans.delete(plan.id);
  }

  /** 0 on a screen, 1 near one, 2 the rest of an open document, 3 prefetch. */
  private priority(plan: Plan, index: number): number | undefined {
    let nearby = false,
      progressive = false,
      prefetch = false;
    for (const focus of plan.readers.values()) {
      if (focus.visible.has(index)) return 0;
      nearby ||= focus.nearby.has(index);
      progressive ||= focus.mode === "progressive";
      prefetch ||= focus.mode === "prefetch";
    }
    if (nearby) return 1;
    if (plan.profile.stream) return progressive ? 2 : prefetch ? 3 : undefined;
    if (plan.mode === "prefetch") return 3;
    return plan.mode === "progressive" && plan.readers.size ? 2 : undefined;
  }

  private next(name: string): { plan: Plan; work: Work[]; background: boolean } | undefined {
    let best:
      | { plan: Plan; priority: number; wanted: { work: Work; priority: number }[] }
      | undefined;
    for (const plan of this.plans.values()) {
      if (plan.profile.account !== name) continue;
      if (plan.cacheKey && this.warming.has(plan.cacheKey)) continue;
      const busy = plan.terms && this.settling.has(JSON.stringify(plan.terms.scope));
      const wanted = plan.work.flatMap((work, index) => {
        const priority = work.state.status === "waiting" ? this.priority(plan, index) : undefined;
        if (priority === undefined || (busy && this.needsTerms(plan, work))) return [];
        return [{ work, priority }];
      });
      if (!wanted.length) continue;
      const priority = Math.min(...wanted.map((item) => item.priority));
      if (!best || priority < best.priority) best = { plan, priority, wanted };
    }
    if (!best) return undefined;
    const { plan, priority } = best;
    const background = priority >= 3;
    const first = !plan.dispatched || background;
    const batch: Work[] = [];
    const keys = new Set<string>();
    let tokens = 0;
    for (const { work } of best.wanted.toSorted((a, b) => a.priority - b.priority)) {
      if (batch[0]?.retry === "alone") break;
      if (batch.length && work.retry !== batch[0]!.retry) continue;
      if (keys.has(work.unit.key)) continue;
      if (batch.length && this.needsTerms(plan, batch[0]!) !== this.needsTerms(plan, work))
        continue;
      const size = estimateTokens(work.unit.source);
      const [maxTokens, maxUnits] = first
        ? [FIRST_TOKENS, background ? BATCH_UNITS : FIRST_UNITS]
        : [BATCH_TOKENS, BATCH_UNITS];
      if (batch.length && (tokens + size > maxTokens || batch.length >= maxUnits)) break;

      keys.add(work.unit.key);
      batch.push(work);
      tokens += size;
    }
    return { plan, work: batch, background };
  }

  private needsTerms(plan: Plan, work: Work) {
    return !!plan.terms && needsTerms(work.unit.source, plan.terms.pending);
  }

  private startTerms(plan: Plan, terms: Settlement, account: Account) {
    const key = JSON.stringify(terms.scope);
    this.settling.add(key);
    account.running++;
    let deferred = false;
    const task = this.choose(plan, terms)
      .catch(() => new Map<string, string>())
      .then((result) =>
        this.ordered(async () => {
          if (result === undefined) {
            deferred = true;
            return;
          }
          if (this.plans.get(plan.id) !== plan) return;
          if (result.size) await this.store.saveTerms(terms.scope, result);
          for (const other of this.plans.values()) {
            const state = other.terms;
            if (!state || JSON.stringify(state.scope) !== key) continue;
            for (const [term, value] of result) state.chosen.set(term, value);
            state.pending = state.pending.filter((c) => !result.has(c.term));
          }
        }),
      )
      .catch(() => {})
      .finally(() => {
        if (!deferred) terms.pending = [];
        this.settling.delete(key);
        account.running--;
        this.schedule();
      });
    this.track(task);
    this.schedule();
  }

  private async choose(plan: Plan, terms: Settlement) {
    const { profile, owner } = plan;
    const { price, model, effort, provider, account, limits, targetLang } = profile;
    const request = termPrompt(
      terms.pending,
      targetLang,
      profile.wiki,
      profile.prompts?.translation,
    );
    const prompt = estimateTokens(request.instructions + request.input) + 60;
    const reservedUsd =
      (prompt * Math.max(price.input, price.cacheWrite) + request.maxOutputTokens * price.output) /
      1e6;
    const empty = new Map<string, string>();
    const id = await this.store.startAttempt(
      { owner, account, model, units: 0, reservedUsd },
      limits,
    );
    if (this.closed || this.plans.get(plan.id) !== plan || !plan.readers.size) {
      if (id !== null) await this.store.abandonAttempt(id, false);
      // No provider call. A future reader of this plan can still settle these terms.
      return undefined;
    }
    if (id === null) return empty;
    let text = "";
    let started = true,
      settled = false;
    try {
      for await (const event of provider.stream({ model, effort, ...request })) {
        if (event.type === "delta") {
          text += event.text;
          continue;
        }
        if (event.usage) {
          await this.store.settleAttempt(id, event.usage, costUsd(event.usage, price));
          settled = true;
        }
        return event.truncated
          ? empty
          : choices(text, terms.pending, targetLang, profile.wiki, profile.prompts?.translation);
      }
      return empty;
    } catch (error) {
      if (error instanceof ProviderError) started = error.started;
      return empty;
    } finally {
      if (!settled) await this.store.abandonAttempt(id, started);
    }
  }

  private schedule() {
    if (this.closed) return;
    for (const [name, account] of this.accounts) {
      if (
        !this.preparing.has(account) &&
        account.degraded === null &&
        account.blockedUntil <= this.now()
      ) {
        const next = this.next(name);
        if (!next) continue;
        const { concurrency } = next.plan.profile;
        // A reader who arrives should find a free slot.
        const slots = next.background && concurrency > 1 ? concurrency - 1 : concurrency;
        if (account.running >= slots) continue;
        if (next.plan.terms && this.needsTerms(next.plan, next.work[0]!)) {
          this.startTerms(next.plan, next.plan.terms, account);
          continue;
        }
        this.dispatch(next.plan, next.work, account);
      }
    }
    for (const plan of this.plans.values()) this.reportIdle(plan);
    this.wakeLater();
  }

  private wakeLater() {
    if (this.wake) clearTimeout(this.wake);
    this.wake = undefined;
    const now = this.now();
    const times = [...this.accounts.values()].map((a) => a.blockedUntil).filter((t) => t > now);
    if (!times.length) return;
    this.wake = setTimeout(
      () => {
        for (const [name, account] of this.accounts)
          if (
            (account.degraded === "unavailable" || account.degraded === "budget") &&
            account.blockedUntil <= this.now()
          )
            this.setDegraded(name, null);
        this.schedule();
      },
      Math.min(...times) - now + 1,
    );
    if (![...this.plans.values()].some((plan) => plan.profile.stream && plan.readers.size))
      this.wake.unref();
  }

  private reportIdle(plan: Plan) {
    const active = plan.work.some(
      (work, index) =>
        this.claimed.has(work) ||
        work.state.status === "translating" ||
        (work.state.status === "waiting" && this.priority(plan, index) !== undefined),
    );
    if (active) plan.idle = false;
    else if (!plan.idle) {
      plan.idle = true;
      const complete = plan.work.every((work) => work.state.status !== "waiting");
      this.emit(plan, { type: "idle", revision: ++plan.revision, complete });
    }
  }

  /** Starts one request, or joins units that another plan already asked for. */
  private dispatch(plan: Plan, batch: readonly Work[], account: Account) {
    // Serialize selection through reservation per account. Readers can still
    // change the next batch while this one is committed to dispatch.
    this.preparing.add(account);
    for (const work of batch) this.claimed.set(work, work.state.generation);
    const task = this.prepare(plan, batch, account)
      .catch(() => {
        for (const work of batch)
          if (
            this.plans.get(plan.id) === plan &&
            this.claimed.get(work) === work.state.generation &&
            work.state.status === "waiting"
          ) {
            this.update(plan, work, { status: "failed", reason: "storage error" });
            this.storageFailed(plan);
          }
      })
      .finally(() => {
        for (const work of batch) this.claimed.delete(work);
        this.preparing.delete(account);
        this.schedule();
      });
    this.track(task);
  }

  private async prepare(plan: Plan, batch: readonly Work[], account: Account) {
    const { profile } = plan;
    const flightKey = (work: Work) =>
      JSON.stringify([
        profile.account,
        profile.model,
        profile.effort,
        work.unit.key,
        profile.prompts,
      ]);
    const own: Work[] = [];
    // Join before reading the cache. An existing flight can finish during the read.
    const pending: Work[] = [];
    for (const work of batch) {
      const flight = this.flights.get(flightKey(work));
      if (flight) {
        const [first] = flight;
        const draft = first?.work.state.draft;
        this.claimed.delete(work);
        flight.add({ plan, work });
        this.update(plan, work, {
          status: "translating",
          ...(draft === undefined ? {} : { draft }),
        });
      } else pending.push(work);
    }
    if (!pending.length) return;
    const stored = await this.store.translations(pending.filter(fresh).map((w) => w.unit.key));
    const withdrawn = (work: Work) =>
      profile.stream && this.priority(plan, work.unit.index) === undefined;
    if (this.closed || this.plans.get(plan.id) !== plan) return;
    for (const work of pending) {
      if (withdrawn(work)) continue;
      const translation = fresh(work) ? stored.get(work.unit.key) : undefined;
      const rejection = fresh(work) ? this.rejected.get(flightKey(work)) : undefined;
      if (translation !== undefined) this.update(plan, work, { status: "verified", translation });
      else if (rejection && rejection.until > this.now()) this.update(plan, work, rejection.state);
      else {
        own.push(work);
        continue;
      }
      this.claimed.delete(work);
    }
    if (!own.length) return;
    const units = own.map((work, i): BatchUnit => {
      const { kind, source, path, column, rowLabel } = work.unit;
      return {
        id: String(i),
        kind,
        source,
        path,
        ...(column ? { column } : {}),
        ...(rowLabel ? { rowLabel } : {}),
        ...(work.previous && !work.retry ? { previous: work.previous } : {}),
      };
    });
    const hints = termHints(
      units.map((u) => u.source),
      profile.wiki,
      plan.terms,
    );
    const prompt =
      estimateTokens(instructions(profile)) +
      estimateTokens(hints) +
      units.reduce((sum, unit) => sum + 60 + estimateTokens(JSON.stringify(unit)) * 2, 0);
    const { price } = profile;
    const reservedUsd =
      (prompt * Math.max(price.input, price.cacheWrite) +
        outputCap(units, profile.effort) * price.output) /
      1e6;
    for (const work of own) this.claimed.set(work, work.state.generation);
    const attempt = await this.store.startAttempt(
      {
        owner: plan.owner,
        account: profile.account,
        model: profile.model,
        units: units.length,
        reservedUsd,
      },
      profile.limits,
    );
    if (
      this.closed ||
      this.plans.get(plan.id) !== plan ||
      own.some(withdrawn) ||
      own.some((work) => this.claimed.get(work) !== work.state.generation)
    ) {
      if (attempt !== null) await this.store.abandonAttempt(attempt, false);
      return;
    }
    if (attempt === null) {
      account.blockedUntil = this.now() - (this.now() % DAY) + DAY;
      this.setDegraded(profile.account, "budget");
      return;
    }
    const { cacheKey } = plan;
    let cold = cacheKey && (this.warmUntil.get(cacheKey) ?? -Infinity) <= this.now();
    if (cold && cacheKey) this.warming.add(cacheKey);
    const firstText = () => {
      if (cacheKey && cold && this.warming.delete(cacheKey)) {
        cold = false;
        for (const [key, until] of this.warmUntil)
          if (until <= this.now()) this.warmUntil.delete(key);
        this.warmUntil.set(cacheKey, this.now() + 30 * 60_000);
        this.schedule();
      }
    };
    plan.dispatched = true;
    account.running++;
    const flights = own.map((work) => {
      const members = new Set([{ plan, work }]);
      this.flights.set(flightKey(work), members);
      this.update(plan, work, { status: "translating" });
      return { key: flightKey(work), members };
    });
    const everyone = (i: number, act: (plan: Plan, work: Work) => void) => {
      for (const member of flights[i]!.members) act(member.plan, member.work);
    };
    const land = (i: number, act: (plan: Plan, work: Work) => void) => {
      if (this.flights.get(flights[i]!.key) !== flights[i]!.members) return;
      this.flights.delete(flights[i]!.key);
      everyone(i, act);
    };
    const retryOr =
      (reason: string, status: "unverified" | "failed", missing: boolean, translation?: string) =>
      (target: Plan, work: Work) => {
        if (work.retry !== "alone") {
          // Missing blocks get one grouped retry before the final isolated attempt.
          work.retry = !work.retry && missing ? "batch" : "alone";
          return this.update(target, work, { status: "waiting" });
        }
        const state = { status, reason, ...(translation ? { translation } : {}) };
        for (const [key, entry] of this.rejected)
          if (entry.until <= this.now()) this.rejected.delete(key);
        this.rejected.set(flightKey(work), {
          owner: target.owner,
          until: this.now() + REJECTED_MS,
          state,
        });
        this.update(target, work, state);
      };

    const storageFailed = () => {
      for (const flight of flights)
        for (const { plan: target } of flight.members) this.storageFailed(target);
    };
    const run = async () => {
      // A failed abandonment leaves a running reservation, still charged in full.
      const abandon = async (started: boolean) => {
        try {
          await this.store.abandonAttempt(attempt, started);
        } catch {
          // Recovery on reopen will mark the attempt unknown.
          storageFailed();
        }
      };
      let settled = false;
      let saving = false;
      const started = this.now();
      let firstTextMs: number | null = null;
      let used: Usage | null = null;
      let usd = reservedUsd;
      let outcome: "ok" | FailureCode = "ok";
      let verified = 0;
      const rejected: string[] = [];
      try {
        for await (const event of translateBatch(profile, profile, units, {
          hints,
          firstText,
          ...(cacheKey ? { cachePrefix: "30m" as const } : {}),
        })) {
          if (event.type === "usage") {
            if (event.usage) {
              used = event.usage;
              usd = costUsd(used, price);
              saving = true;
              await this.store.settleAttempt(attempt, used, usd);
              saving = false;
              settled = true;
            }
            continue;
          }
          const i = Number(event.id);
          firstTextMs ??= this.now() - started;
          if (event.type === "delta")
            everyone(i, (target, work) => {
              work.state.draft = (work.state.draft ?? "") + event.text;
              this.emit(target, {
                type: "delta",
                revision: ++target.revision,
                index: work.state.index,
                generation: work.state.generation,
                text: event.text,
              });
            });
          else if (event.type === "verified") {
            verified++;
            // Everyone who asked for it was erased.
            if (!flights[i]!.members.size) continue;
            const { key, source } = own[i]!.unit;
            // Stored before it is announced, so a reader never sees text that a
            // restart would lose.
            saving = true;
            await this.ordered(async () => {
              if (!flights[i]!.members.size) return;
              await this.store.saveTranslation(
                plan.owner,
                { key, source, translation: event.translation },
                {
                  provider: profile.provider.id,
                  model: profile.model,
                  effort: profile.effort,
                  promptVersion: PROMPT_VERSION,
                  ...(profile.wiki ? { wikiDigest: profile.wiki.digest } : {}),
                },
              );
            });
            saving = false;
            land(i, (target, work) =>
              this.update(target, work, {
                status: "verified",
                translation: event.translation,
              }),
            );
          } else {
            rejected.push(event.reason);
            land(
              i,
              retryOr(
                event.reason,
                "unverified",
                event.translation === null,
                event.translation ?? undefined,
              ),
            );
          }
        }
        account.failures = 0;
      } catch (error) {
        const failure =
          error instanceof ProviderError
            ? error
            : new ProviderError("interrupted", "internal error", true);
        outcome = failure.code;
        if (!settled) {
          await abandon(failure.started);
          usd = failure.started ? reservedUsd : 0;
        }
        settled = true;
        if (saving) {
          storageFailed();
          own.forEach((_, i) =>
            land(i, (target, work) =>
              this.update(target, work, {
                status: "failed",
                reason: "internal error",
              }),
            ),
          );
          return;
        }
        this.onFailure(profile.account, account, failure);
        const blameless = ["authentication", "quota", "rate_limited"].includes(failure.code);
        own.forEach((_, i) =>
          land(i, (target, work) =>
            blameless
              ? this.update(target, work, { status: "waiting" })
              : retryOr(failure.message, "failed", firstTextMs !== null)(target, work),
          ),
        );
      } finally {
        if (cold && cacheKey) this.warming.delete(cacheKey);
        if (!settled) await abandon(true);
        account.running--;
        this.observe({
          type: "request",
          owner: plan.owner,
          model: profile.model,
          effort: profile.effort,
          outcome,
          units: units.length,
          verified,
          rejected,
          durationMs: this.now() - started,
          firstTextMs,
          usage: used,
          usd,
        });
      }
    };
    this.track(run().finally(() => this.schedule()));
  }

  private onFailure(name: string, account: Account, failure: ProviderError) {
    if (failure.code === "authentication" || failure.code === "quota") {
      this.setDegraded(name, failure.code);
      return;
    }
    account.failures++;
    if (failure.code !== "rate_limited" && account.failures >= BREAKER_FAILURES) {
      account.blockedUntil = this.now() + BREAKER_MS;
      this.setDegraded(name, "unavailable");
      return;
    }
    const backoff = failure.retryAfterMs ?? Math.min(30_000, 500 * 2 ** (account.failures - 1));
    account.blockedUntil = Math.max(account.blockedUntil, this.now() + backoff);
  }
}
