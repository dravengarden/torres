import { createHash } from "node:crypto";
import type {
  ClientUnit,
  DegradedReason,
  ServiceEvent,
  ServiceUsage,
  Submission,
  UnitState,
} from "./api.ts";
import { assemble } from "./compose.ts";
import { amounts, count } from "./config.ts";
import type { Wording } from "./prompt.ts";
import type { Effort, Price, Provider } from "./provider.ts";
import { MAX_SOURCE_BYTES, TranslationService, type Profile, type Snapshot } from "./service.ts";
import type { Limits, Storage } from "./storage.ts";
import { parseWiki } from "./wiki.ts";
import { Store } from "./store.ts";

export interface TorresOptions {
  storage: Storage | string;
  provider: Provider;
  model: string;
  effort: Effort;
  price: Price;
  limits: Limits;
  concurrency: number;
}
export interface StreamOptions {
  library: string;
  target: string;
  owner?: string;
  wiki?: string;
  newTerms?: "off" | "first";
  promptCache?: "off" | "30m";
  prompts?: Wording & { revision?: string | number };
}
export interface FileInput {
  path: string;
  lineage: string;
  revision: number;
  source: string;
  format?: "markdown";
  mode?: Submission["mode"];
}
export interface TranslationResult {
  text: string;
  complete: boolean;
  reason: DegradedReason | null;
  kept: { index: number; from: number; to: number; reason: string }[];
}
export type JobEvent = ({ type: "snapshot"; plan: ClientUnit[] } & Snapshot) | ServiceEvent;
export interface Job extends AsyncIterable<JobEvent> {
  focus(view: { visible: readonly number[]; nearby?: readonly number[] }): void;
  retranslate(indexes?: readonly number[]): void;
  cancel(): void;
  result(): Promise<TranslationResult>;
}
export interface Stream {
  translate(file: FileInput): Job;
  lookup(file: FileInput): Promise<TranslationResult>;
}
export interface Torres {
  openStream(options: StreamOptions): Stream;
  erase(library: string, owner?: string): Promise<boolean>;
  usage(): Promise<ServiceUsage>;
  close(): Promise<void>;
}
export type ErrorCode = "cancelled" | "closed" | "erased" | "storage" | "input";
export class TorresError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string = code) {
    super(message);
    this.name = "TorresError";
    this.code = code;
  }
}

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new TorresError("input", message);
}
function options(value: object, allowed: string[]) {
  check(value && typeof value === "object" && !Array.isArray(value), "Expected an options object");
  for (const key of Object.keys(value)) check(allowed.includes(key), `Unsupported option: ${key}`);
}
function text(value: string, name: string) {
  check(
    typeof value === "string" && value.length && value.isWellFormed() && !value.includes("\0"),
    `Invalid ${name}`,
  );
}
function indexes(value: readonly number[]) {
  check(
    Array.isArray(value) && value.every((n) => Number.isSafeInteger(n) && n >= 0),
    "Expected non-negative block indexes",
  );
  return [...value];
}
function submission(library: string, file: FileInput): Submission {
  options(file, ["path", "lineage", "revision", "source", "format", "mode"]);
  text(file.path, "path");
  text(file.lineage, "lineage");
  check(Number.isSafeInteger(file.revision) && file.revision >= 0, "Invalid revision");
  check(
    typeof file.source === "string" &&
      file.source.isWellFormed() &&
      Buffer.byteLength(file.source) <= MAX_SOURCE_BYTES,
    "Expected a Markdown string up to 4 MiB",
  );
  check(
    file.format === undefined || file.format === "markdown",
    "Only markdown format is supported",
  );
  const mode = file.mode === undefined ? "progressive" : file.mode;
  check(["progressive", "lazy", "prefetch"].includes(mode), "Invalid mode");
  return {
    library,
    path: file.path,
    lineage: file.lineage,
    revision: file.revision,
    source: file.source,
    mode,
  };
}

function wording(prompts: StreamOptions["prompts"]): Pick<Profile, "prompts" | "styleRevision"> {
  if (prompts === undefined) return { styleRevision: 1 };
  options(prompts, ["system", "translation", "revision"]);
  const { system, translation, revision } = prompts;
  if (system !== undefined) text(system, "system prompt");
  if (translation !== undefined) text(translation, "translation prompt");
  if (system === undefined && translation === undefined) {
    check(revision === undefined, "A prompt revision needs custom wording");
    return { styleRevision: 1 };
  }
  if (typeof revision === "string") text(revision, "prompt revision");
  else check(revision === undefined || Number.isSafeInteger(revision), "Invalid prompt revision");
  const custom = { ...(system ? { system } : {}), ...(translation ? { translation } : {}) };
  const styleRevision =
    revision === undefined
      ? createHash("sha256").update(JSON.stringify(custom)).digest("hex")
      : `revision:${JSON.stringify(revision)}`;
  return { prompts: custom, styleRevision };
}

function output(
  source: string,
  plan: ClientUnit[],
  states: UnitState[],
  pause: DegradedReason | null,
): TranslationResult {
  const kept: TranslationResult["kept"] = [];
  const translated = assemble(source, plan, ({ index, from, to }) => {
    const state = states[index]!;
    if (state.status === "verified") return state.translation;
    kept.push({ index, from, to, reason: state.reason ?? pause ?? state.status });
    return undefined;
  });
  return { text: translated, kept, complete: !kept.length, reason: kept.length ? pause : null };
}

async function stored<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof TorresError) throw error;
    throw new TorresError("storage");
  }
}

interface Active {
  owner: string;
  library: string;
  stop(code: ErrorCode): void;
}

export function createTorres(config: TorresOptions): Torres {
  options(config, ["storage", "provider", "model", "effort", "price", "limits", "concurrency"]);
  const { storage, provider, model, effort, concurrency } = config;
  check(
    provider && typeof provider.stream === "function" && provider.enforcesOutputCap,
    "Provider must enforce output limits",
  );
  text(provider.id, "provider id");
  text(model, "model");
  check(["none", "low", "medium"].includes(effort), "Invalid effort");
  let price: Price, limits: Limits;
  try {
    count(concurrency, "concurrency", 64);
    price = { ...amounts(config.price, "price", ["input", "cachedInput", "cacheWrite", "output"]) };
    limits = { ...amounts(config.limits, "limits", ["dailyUsd", "monthlyUsd"]) };
  } catch (error) {
    throw new TorresError("input", (error as Error).message);
  }
  if (typeof storage === "string") text(storage, "storage path");
  else
    check(
      storage && typeof storage.startAttempt === "function",
      "Expected a storage instance or SQLite path",
    );
  let store: Storage;
  try {
    store = typeof storage === "string" ? new Store(storage) : storage;
  } catch {
    throw new TorresError("storage");
  }
  const service = new TranslationService(store);
  const base: Profile = {
    provider,
    account: provider.id,
    model,
    effort,
    price,
    limits,
    concurrency,
    targetLang: "zh-CN",
    notes: "",
    glossary: [],
    styleRevision: 1,
    stream: true,
  };
  const active = new Set<Active>();
  let closing: Promise<void> | undefined;
  const ensureOpen = () => {
    if (closing) throw new TorresError("closed");
  };
  let sequence = 0;
  return {
    openStream(input) {
      ensureOpen();
      options(input, ["owner", "library", "target", "prompts", "wiki", "newTerms", "promptCache"]);
      const { owner = "default", library, target } = input;
      text(owner, "owner");
      text(library, "library");
      text(target, "target");
      const { newTerms = "off", promptCache = "30m" } = input;
      check(newTerms === "off" || newTerms === "first", "Invalid newTerms");
      check(promptCache === "off" || promptCache === "30m", "Invalid promptCache");
      const profile: Profile = {
        ...base,
        targetLang: target,
        ...wording(input.prompts),
        newTerms,
        promptCache,
      };
      if (input.wiki !== undefined) {
        try {
          profile.wiki = parseWiki(input.wiki, target);
        } catch (error) {
          throw new TorresError("input", (error as Error).message);
        }
      }
      return {
        translate(file) {
          ensureOpen();
          const doc = submission(library, file);
          const start = (retry?: readonly number[]) => {
            ensureOpen();
            return runJob(service, active, owner, profile, doc, String(++sequence), retry);
          };
          let run = start();
          return {
            focus: (view) => run.focus(view),
            retranslate(units) {
              const retry = units === undefined ? [] : indexes(units);
              if (run.finished) {
                if (run.error && run.error.code !== "storage") throw run.error;
                run = start(retry);
              } else run.retry(retry);
            },
            cancel: () => run.stop("cancelled"),
            result: () => run.result(),
            [Symbol.asyncIterator]: () => run.events(),
          };
        },
        async lookup(file) {
          ensureOpen();
          const doc = submission(library, file);
          const { plan, stored: found } = await stored(() => service.lookup(owner, profile, doc));
          return output(
            doc.source,
            plan,
            plan.map(({ index, key }): UnitState => {
              const translation = found.get(key);
              return translation === undefined
                ? { index, generation: 0, status: "waiting", reason: "missing" }
                : { index, generation: 0, status: "verified", translation };
            }),
            null,
          );
        },
      };
    },
    async erase(library, owner = "default") {
      ensureOpen();
      text(library, "library");
      text(owner, "owner");
      for (const job of active)
        if (job.library === library && job.owner === owner) job.stop("erased");
      return stored(() => service.erase(owner, library));
    },
    async usage() {
      ensureOpen();
      const usage = await stored(() => service.usage(base));
      return { ...usage, limits: { ...usage.limits } };
    },
    close() {
      if (!closing) {
        for (const job of active) job.stop("closed");
        closing = stored(async () => {
          await service.close();
          if (typeof storage === "string") await store.close();
        });
      }
      return closing;
    },
  };
}

// One reader and one subscription per job, independent of how many consumers
// iterate. A finished job releases both and retains its last snapshot.
function runJob(
  service: TranslationService,
  active: Set<Active>,
  owner: string,
  profile: Profile,
  doc: Submission,
  reader: string,
  initial?: readonly number[],
) {
  const done = Promise.withResolvers<TranslationResult>();
  // A caller may use only the iterator or abandon the job without awaiting it.
  void done.promise.catch(() => {});
  const listeners = new Set<(event?: JobEvent) => void>();
  let sub: ReturnType<TranslationService["subscribe"]>;
  let plan: ClientUnit[] = [];
  let last: Snapshot | undefined;
  let seq = 0,
    mode = doc.mode;
  let visible: number[] = [],
    nearby: number[] = [];
  let pending = initial;
  const snapshot = (): JobEvent => ({
    type: "snapshot",
    ...(last ? structuredClone(last) : sub!.current()),
    plan: plan.map((unit) => ({ ...unit })),
  });
  const publish = (event?: JobEvent) => {
    for (const send of listeners) send(event);
  };
  function finish(error?: TorresError) {
    if (run.finished) return;
    run.finished = true;
    active.delete(run);
    if (sub) {
      last = sub.current();
      service.leave(owner, last.id, reader);
      sub.unsubscribe();
      sub = undefined;
    }
    if (error) {
      run.error = error;
      done.reject(error);
    } else done.resolve(output(doc.source, plan, last!.units, last!.degraded));
    publish();
  }
  function onEvent(event: ServiceEvent) {
    publish(event);
    if ((event.type === "idle" && event.complete) || (event.type === "degraded" && event.reason))
      finish();
  }
  function focus() {
    if (sub) service.focus(owner, sub.snapshot.id, reader, { seq: ++seq, visible, nearby, mode });
  }
  const run = {
    owner,
    library: doc.library,
    finished: false,
    error: undefined as TorresError | undefined,
    stop(code: ErrorCode) {
      finish(new TorresError(code));
    },
    focus(view: Parameters<Job["focus"]>[0]) {
      options(view, ["visible", "nearby"]);
      visible = indexes(view.visible);
      nearby = indexes(view.nearby ?? []);
      focus();
    },
    retry(units: readonly number[]) {
      if (!sub) {
        pending =
          pending === undefined
            ? units
            : pending.length && units.length
              ? [...new Set([...pending, ...units])]
              : [];
        return;
      }
      const { degraded } = sub.snapshot;
      const selected = units.length
        ? units
        : sub
            .current()
            .units.filter((unit) => !degraded || unit.status !== "verified")
            .map((unit) => unit.index);
      service.retranslate(owner, sub.snapshot.id, selected);
    },
    result() {
      if (mode === "lazy") {
        mode = "progressive";
        focus();
      }
      return done.promise;
    },
    async *events(): AsyncGenerator<JobEvent> {
      const queue: JobEvent[] = [];
      let wake: (() => void) | undefined;
      const send = (event?: JobEvent) => {
        if (event) {
          if (queue.length >= 64) queue.splice(0, queue.length, snapshot());
          else queue.push(event);
        }
        wake?.();
      };
      if (sub || last) queue.push(snapshot());
      listeners.add(send);
      try {
        while (true) {
          if (run.error) throw run.error;
          if (queue.length) yield queue.shift()!;
          else if (run.finished) return;
          else
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
        }
      } finally {
        listeners.delete(send);
      }
    },
  };
  active.add(run);
  // All demand belongs to the reader, even when the job is prefetching.
  void service
    .submit(owner, profile, { ...doc, mode: "lazy" })
    .then(({ id, plan: units }) => {
      if (run.finished) return;
      plan = units.map(({ index, kind, from, to, linePrefix, key }) => ({
        index,
        kind,
        from,
        to,
        linePrefix,
        key,
      }));
      sub = service.subscribe(
        owner,
        id,
        onEvent,
        () => run.stop("erased"),
        () => run.stop("storage"),
      );
      if (!sub) return run.stop("erased");
      if (listeners.size) publish(snapshot());
      if (pending) run.retry(pending);
      else if (
        sub.snapshot.degraded ||
        sub.snapshot.units.every((u) => !["waiting", "translating"].includes(u.status))
      )
        return finish();
      focus();
    })
    .catch(() => run.stop("storage"));
  return run;
}
