import type { ServiceUsage } from "../../src/api.ts";

/** Shows the console's server that its own page is asking. */
export const HEADERS = { "x-torres-console": "1" };
export const TRANSLATIONS = "/api/v1/translations";

export async function fetchUsage(signal: AbortSignal): Promise<ServiceUsage> {
  const response = await fetch("/api/v1/usage", { headers: HEADERS, signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return (await response.json()) as ServiceUsage;
}
