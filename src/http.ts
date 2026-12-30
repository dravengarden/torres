import { randomUUID } from "node:crypto";
import type { IncomingMessage, RequestListener, ServerResponse } from "node:http";
import type { ServiceEvent, Submission, UnitState } from "./api.ts";
import { MAX_SOURCE_BYTES, type Profile, type TranslationService } from "./service.ts";

export interface Client {
  owner: string;
  profile: Profile;
}

export interface HttpOptions {
  service: TranslationService;
  /** Who is calling, or null. An open stream is checked again at every `beatMs`,
   * so it ends soon after its client lost access. */
  authenticate: (request: IncomingMessage) => Client | null;
  leaveAfterMs?: number;
  beatMs?: number;
}

const MAX_FOCUS = 1_000;
const SNAPSHOT_PAGE = 200;
/** A reader that stopped reading reconnects and gets a new snapshot. */
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;

class RequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    // JSON escapes can grow the source, by a factor of two for ordinary text.
    if (size > MAX_SOURCE_BYTES * 2 + 65_536) throw new RequestError(413, "body too large");
    chunks.push(chunk);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof value === "object" && value !== null && !Array.isArray(value))
      return value as Record<string, unknown>;
  } catch {
    // Reported below.
  }
  throw new RequestError(400, "the body must be a JSON object");
}

function text(body: Record<string, unknown>, name: string, max: number): string {
  const value = body[name];
  if (typeof value !== "string" || !value || value.length > max)
    throw new RequestError(400, `${name} must be a string of 1 to ${max} characters`);
  // The database would store another string, which no erase could match.
  if (!value.isWellFormed()) throw new RequestError(400, `${name} must be valid Unicode`);
  return value;
}

function integer(body: Record<string, unknown>, name: string): number {
  const value = body[name];
  if (!Number.isSafeInteger(value) || (value as number) < 0)
    throw new RequestError(400, `${name} must be a non-negative integer`);
  return value as number;
}

function indexes(body: Record<string, unknown>, name: string): number[] {
  const value = body[name] ?? [];
  if (
    !Array.isArray(value) ||
    value.length > MAX_FOCUS ||
    !value.every((item) => Number.isSafeInteger(item) && item >= 0)
  )
    throw new RequestError(400, `${name} must hold at most ${MAX_FOCUS} unit indexes`);
  return value;
}

const focusOf = (body: Record<string, unknown>) => ({
  reader: text(body, "reader", 100),
  seq: integer(body, "seq"),
  visible: indexes(body, "visible"),
  nearby: indexes(body, "nearby"),
});

function submissionOf(body: Record<string, unknown>): Submission {
  const { source, mode, frontmatter } = body;
  if (typeof source !== "string") throw new RequestError(400, "source must be a string");
  if (Buffer.byteLength(source) > MAX_SOURCE_BYTES)
    throw new RequestError(413, "the document is larger than 4 MiB");
  if (mode !== "progressive" && mode !== "lazy" && mode !== "prefetch")
    throw new RequestError(400, "mode must be progressive, lazy or prefetch");
  return {
    library: text(body, "library", 500),
    path: text(body, "path", 2_000),
    lineage: text(body, "lineage", 500),
    revision: integer(body, "revision"),
    source,
    mode,
    ...(typeof frontmatter === "boolean" ? { frontmatter } : {}),
  };
}

function reply(response: ServerResponse, status: number, body?: unknown) {
  response.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(body === undefined ? undefined : JSON.stringify(body));
}

export function createHandler(options: HttpOptions): RequestListener {
  const { service, authenticate } = options;
  const leaveAfterMs = options.leaveAfterMs ?? 30_000;
  /** Open streams, and pending departures, by plan and reader. */
  const streams = new Map<string, symbol>();

  function events(request: IncomingMessage, response: ServerResponse, owner: string, id: string) {
    const url = new URL(request.url ?? "/", "http://service");
    const reader = url.searchParams.get("reader") || randomUUID();
    const send = (event: string, data: unknown) => {
      if (response.writableLength > MAX_BUFFERED_BYTES) response.destroy();
      else if (!response.destroyed)
        response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const subscription = service.subscribe(
      owner,
      id,
      (event: ServiceEvent) => send(event.type, event),
      // Not `end`: a slow reader would still receive the buffered text.
      () => response.destroy(),
    );
    if (!subscription) throw new RequestError(404, "unknown translation");
    const { snapshot, unsubscribe } = subscription;
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    });
    // No event can come between the subscription and these writes.
    const known = snapshot.units.filter((unit) => unit.status !== "waiting" || unit.previous);
    for (let at = 0; at < known.length; at += SNAPSHOT_PAGE)
      send("snapshot", {
        revision: snapshot.revision,
        units: known.slice(at, at + SNAPSHOT_PAGE),
      });
    send("ready", { revision: snapshot.revision, degraded: snapshot.degraded });
    const key = `${id}\0${reader}`;
    const stream = Symbol(reader);
    streams.set(key, stream);
    const admitted = () => {
      try {
        return authenticate(request)?.owner === owner;
      } catch {
        return false;
      }
    };
    const beat = setInterval(() => {
      if (!admitted()) response.destroy();
      else if (!response.destroyed) response.write(": keep-alive\n\n");
    }, options.beatMs ?? 15_000);
    response.on("close", () => {
      clearInterval(beat);
      unsubscribe();
      setTimeout(() => {
        // Unless the same reader has connected again.
        if (streams.get(key) !== stream) return;
        streams.delete(key);
        service.leave(owner, id, reader);
      }, leaveAfterMs).unref();
    });
  }

  async function route(request: IncomingMessage, response: ServerResponse) {
    const client = authenticate(request);
    if (!client) throw new RequestError(401, "not authorized");
    const { owner, profile } = client;
    const readBody = async () => {
      const body = await readJson(request);
      // Access may have ended while the body arrived.
      if (authenticate(request)?.owner !== owner) throw new RequestError(401, "not authorized");
      return body;
    };
    const { pathname, searchParams } = new URL(request.url ?? "/", "http://service");
    if (pathname === "/v1/translations" && request.method === "POST") {
      const body = await readBody();
      const input = submissionOf(body);
      const focus =
        typeof body.focus === "object" && body.focus !== null
          ? focusOf(body.focus as Record<string, unknown>)
          : undefined;
      const { plan, units, ...rest } = await service.submit(owner, profile, input);
      if (focus) service.focus(owner, rest.id, focus.reader, focus);
      const visible = new Set([...(focus?.visible ?? []), ...(focus?.nearby ?? [])]);
      return reply(response, 200, {
        ...rest,
        // Ranges are UTF-16 offsets into the submitted source.
        units: plan.map(({ index, kind, from, to, linePrefix, key }) => ({
          index,
          kind,
          from,
          to,
          linePrefix,
          key,
        })),
        states: units.filter((unit: UnitState) => visible.has(unit.index)),
      });
    }
    if (pathname === "/v1/usage" && request.method === "GET")
      return reply(response, 200, await service.usage(profile));
    if (pathname === "/v1/documents" && request.method === "DELETE") {
      const library = text(Object.fromEntries(searchParams), "library", 500);
      if (await service.erase(owner, library)) return reply(response, 204);
      throw new RequestError(503, "the text is not erased from disk yet; repeat the request");
    }
    const match = /^\/v1\/translations\/([0-9a-f]{32})(?:\/(events|focus|retranslate))?$/.exec(
      pathname,
    );
    const id = match?.[1];
    if (!id) throw new RequestError(404, "unknown path");
    const action = `${request.method} ${match[2] ?? ""}`;
    if (action === "GET events") return events(request, response, owner, id);
    if (action === "PUT focus") {
      const focus = focusOf(await readBody());
      if (!service.focus(owner, id, focus.reader, focus))
        throw new RequestError(404, "unknown translation");
      return reply(response, 204);
    }
    if (action === "POST retranslate") {
      if (!service.retranslate(owner, id, indexes(await readBody(), "units")))
        throw new RequestError(404, "unknown translation");
      return reply(response, 204);
    }
    if (action === "DELETE ") {
      service.leave(owner, id, searchParams.get("reader") ?? "");
      return reply(response, 204);
    }
    throw new RequestError(405, "method not allowed");
  }

  return (request, response) => {
    route(request, response).catch((error: unknown) => {
      if (response.headersSent) return response.destroy();
      if (error instanceof RequestError)
        return reply(response, error.status, { error: error.message });
      console.error("request failed:", error instanceof Error ? error.name : "unknown");
      reply(response, 500, { error: "internal error" });
    });
  };
}
