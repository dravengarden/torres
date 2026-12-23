import type { DegradedReason, UsageDay } from "../../src/api.ts";

export function usd(amount: number): string {
  if (amount === 0) return "$0";
  if (amount < 0.0001) return "<$0.0001";
  return `$${amount.toFixed(amount < 0.1 ? 4 : 2)}`;
}

export const limitUsd = (amount: number) => `$${amount.toFixed(2)}`;

export function duration(ms: number): string {
  return ms < 60_000 ? `${(ms / 1_000).toFixed(1)} s` : `${Math.round(ms / 60_000)} min`;
}

export function bytes(size: number): string {
  if (size < 1024 * 1024) return `${Math.ceil(size / 1024)} KiB`;
  return `${(size / 1024 / 1024).toFixed(1)} MiB`;
}

export const plural = (n: number, one: string) =>
  `${n.toLocaleString("en")} ${one}${n === 1 ? "" : "s"}`;

/** Why nothing new is translated, and what ends it. */
export const STOPPED: Record<DegradedReason, string> = {
  budget: "The spending limit is reached. New translations start again when it renews (UTC).",
  authentication: "The provider rejects the API key. Replace the key, then restart the service.",
  quota: "The provider account has no credit left. Add credit there, then try again.",
  unavailable: "The provider does not answer. The service tries again within a minute.",
};

const DAY = 86_400_000;

/** The last `count` days in order, with zeros for days without a request. */
export function everyDay(days: readonly UsageDay[], now: number, count: number): UsageDay[] {
  const known = new Map(days.map((day) => [day.day, day]));
  return Array.from({ length: count }, (_, i) => {
    const day = new Date(now - (count - 1 - i) * DAY).toISOString().slice(0, 10);
    const none = { day, requests: 0, lost: 0, units: 0, usd: 0, tokensInput: 0, tokensOutput: 0 };
    return known.get(day) ?? none;
  });
}
