import { useEffect, useState } from "react";
import type { ServiceUsage } from "../../src/api.ts";
import { fetchUsage } from "./api.ts";

const EVERY_MS = 5_000;

/** The latest numbers while the page is visible. `stale` when the last try failed. */
export function useUsage(): { usage: ServiceUsage | null; stale: boolean } {
  const [value, setValue] = useState<{ usage: ServiceUsage | null; stale: boolean }>({
    usage: null,
    stale: false,
  });
  useEffect(() => {
    const ended = new AbortController();
    const load = async () => {
      if (document.hidden) return;
      try {
        const usage = await fetchUsage(ended.signal);
        setValue({ usage, stale: false });
      } catch {
        if (!ended.signal.aborted) setValue(({ usage }) => ({ usage, stale: true }));
      }
    };
    void load();
    const timer = setInterval(load, EVERY_MS);
    document.addEventListener("visibilitychange", load);
    return () => {
      ended.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", load);
    };
  }, []);
  return value;
}
