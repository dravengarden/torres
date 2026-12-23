import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import type { Extent } from "../../src/viewport.ts";
import { type OpenDocument, type Screen, Session, type SessionState } from "./session.ts";

const MOVING_MS = 120;

/** Measures the page: `[data-block]` elements below `root`, scrolled by the window. */
function pageScreen(root: () => HTMLElement | null) {
  let last = { top: window.scrollY, at: performance.now() };
  let velocity = 0;
  const scrolled = () => {
    const now = { top: window.scrollY, at: performance.now() };
    velocity = (now.top - last.top) / Math.max(1, now.at - last.at);
    last = now;
  };
  const measure: Screen["measure"] = () => {
    const moving = performance.now() - last.at < MOVING_MS;
    // Behind another page nothing is on the screen, so nothing is asked for.
    const area = root()?.offsetParent ? root() : null;
    const blocks = [...(area?.querySelectorAll<HTMLElement>("[data-block]") ?? [])].map(
      (element): Extent => {
        const { top, bottom } = element.getBoundingClientRect();
        return { index: Number(element.dataset.block), top, bottom };
      },
    );
    const selection = window.getSelection();
    const holder = selection?.isCollapsed ? null : selection?.anchorNode?.parentElement;
    const held = holder?.closest<HTMLElement>("[data-block]")?.dataset.block;
    return {
      blocks,
      view: { top: 0, height: window.innerHeight, velocity: moving ? velocity : 0 },
      moving,
      selected: held === undefined ? null : Number(held),
    };
  };
  return { screen: { measure }, scrolled };
}

/** Keeps a document open while the component is mounted. */
export function useSession(document: OpenDocument): {
  state: SessionState;
  root: React.RefObject<HTMLDivElement | null>;
  retry: (blocks?: readonly number[]) => void;
} {
  const root = useRef<HTMLDivElement>(null);
  const listeners = useRef(new Set<() => void>());
  const session = useRef<Session>(null);
  session.current ??= new Session(document, () => listeners.current.forEach((run) => run()));
  const subscribe = useCallback((run: () => void) => {
    listeners.current.add(run);
    return () => void listeners.current.delete(run);
  }, []);
  const state = useSyncExternalStore(subscribe, () => session.current!.state);

  useEffect(() => {
    const { current } = session;
    const { screen, scrolled } = pageScreen(() => root.current);
    const onScroll = () => {
      scrolled();
      current!.look();
    };
    current!.open();
    current!.attach(screen);
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", current!.look);
    // Also when the page comes back from behind another one.
    const appeared = new ResizeObserver(current!.look);
    appeared.observe(root.current!);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", current!.look);
      appeared.disconnect();
      current!.close();
    };
  }, []);

  const retry = useCallback(
    (blocks?: readonly number[]) => void session.current!.retry(blocks),
    [],
  );
  return { state, root, retry };
}
