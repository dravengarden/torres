import { BlockList, isIPv4 } from "node:net";
import { isAbsolute } from "node:path";
import type { Effort, Price } from "./provider.ts";
import type { Limits } from "./storage.ts";

/** Settings of the server. They hold no secret, only the paths of the files that do. */
export interface Config {
  host: string;
  port: number;
  database: string;
  /** Translations that nobody used for longest go first above this size. */
  maxDatabaseMb: number;
  clientsFile: string;
  apiKeyFile: string;
  model: string;
  effort: Effort;
  /** USD per million tokens. The limits are only as right as these. */
  price: Price;
  limits: Limits;
  concurrency: number;
  targetLang: string;
  /** An OTLP/HTTP collector for log records, or null for none. */
  telemetryEndpoint: string | null;
}

type Fields = Record<string, unknown>;

// Requests are plain HTTP, so the address must not be reachable from other networks:
// loopback, or the shared address space that overlay networks use.
const PRIVATE = new BlockList();
PRIVATE.addSubnet("127.0.0.0", 8);
PRIVATE.addSubnet("100.64.0.0", 10);

export const isPrivate = (host: string) => host === "::1" || (isIPv4(host) && PRIVATE.check(host));

export function origin(value: unknown, at: string): string {
  const url = typeof value === "string" ? URL.parse(value) : null;
  if (!url || url.protocol !== "http:" || !isPrivate(url.hostname) || url.href !== `${url.origin}/`)
    throw new Error(`${at} must be null or like http://127.0.0.1:4318, on a private address`);
  return url.origin;
}

export function fields(value: unknown, at: string, names: readonly string[]): Fields {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`${at} must be an object`);
  const unknown = Object.keys(value).find((name) => !names.includes(name));
  if (unknown !== undefined) throw new Error(`${at} has an unknown field ${unknown}`);
  const missing = names.find((name) => !(name in value));
  if (missing !== undefined) throw new Error(`${at} needs ${missing}`);
  return value as Fields;
}

export function amounts<Name extends string>(
  value: unknown,
  at: string,
  names: readonly Name[],
): Record<Name, number> {
  const given = fields(value, at, names);
  for (const name of names) {
    const amount = given[name];
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0)
      throw new Error(`${at}.${name} must be a positive number`);
  }
  return given as Record<Name, number>;
}

export function count(value: unknown, at: string, max: number): number {
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > max)
    throw new Error(`${at} must be a whole number from 1 to ${max}`);
  return value as number;
}

export function path(value: unknown, at: string): string {
  if (typeof value !== "string" || !isAbsolute(value))
    throw new Error(`${at} must be an absolute path`);
  return value;
}

/** Every field is required, so that no limit or price is assumed. */
export function parseConfig(json: string): Config {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    // The parser's message would quote a key file given by mistake.
    throw new Error("the configuration is not JSON");
  }
  const config = fields(value, "the configuration", [
    "host",
    "port",
    "database",
    "maxDatabaseMb",
    "clientsFile",
    "apiKeyFile",
    "model",
    "effort",
    "price",
    "limits",
    "concurrency",
    "targetLang",
    "telemetryEndpoint",
  ]);
  const { host, model, effort, targetLang, telemetryEndpoint } = config;
  if (typeof host !== "string" || !isPrivate(host))
    throw new Error("host must be a loopback or overlay (100.64.0.0/10) address");
  if (typeof model !== "string" || !/^[\w.:-]{1,100}$/.test(model))
    throw new Error("model must be a model name");
  if (effort !== "none" && effort !== "low" && effort !== "medium")
    throw new Error("effort must be none, low or medium");
  if (targetLang !== "zh-CN") throw new Error("targetLang must be zh-CN: no other is tested");
  return {
    host,
    port: count(config.port, "port", 65_535),
    database: path(config.database, "database"),
    maxDatabaseMb: count(config.maxDatabaseMb, "maxDatabaseMb", 1_000_000),
    clientsFile: path(config.clientsFile, "clientsFile"),
    apiKeyFile: path(config.apiKeyFile, "apiKeyFile"),
    model,
    effort,
    price: amounts(config.price, "price", ["input", "cachedInput", "cacheWrite", "output"]),
    limits: amounts(config.limits, "limits", ["dailyUsd", "monthlyUsd"]),
    concurrency: count(config.concurrency, "concurrency", 64),
    targetLang,
    telemetryEndpoint:
      telemetryEndpoint === null ? null : origin(telemetryEndpoint, "telemetryEndpoint"),
  };
}
