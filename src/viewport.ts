// Scroll logic for readers, without a DOM. The host measures; these decide.
import type { FocusUnits } from "./client.ts";

export interface Extent {
  index: number;
  top: number;
  bottom: number;
}

export interface Viewport {
  top: number;
  height: number;
  /** Pixels per millisecond, positive when scrolling down. */
  velocity: number;
}

const FLING_SCREENS_PER_SECOND = 5;
const MAX_AHEAD = 4;
const BEHIND = 0.5;

/** The units to translate first, nearest first, or null during a fling: what
 * flies past is not worth paying for. Call again when the scroll settles. */
export function focusFor(rows: Iterable<Extent>, view: Viewport): FocusUnits | null {
  const height = Math.max(view.height, 1);
  const speed = (view.velocity * 1000) / height;
  if (Math.abs(speed) > FLING_SCREENS_PER_SECOND) return null;
  const ahead = Math.min(MAX_AHEAD, 1 + Math.abs(speed)) * height;
  const behind = BEHIND * height;
  const bottom = view.top + height;
  const from = view.top - (speed < 0 ? ahead : behind);
  const to = bottom + (speed < 0 ? behind : ahead);
  const visible: number[] = [];
  const nearby: { index: number; distance: number }[] = [];
  for (const row of rows) {
    if (row.bottom > view.top && row.top < bottom) visible.push(row.index);
    else if (row.bottom > from && row.top < to)
      nearby.push({
        index: row.index,
        distance: row.top >= bottom ? row.top - bottom : view.top - row.bottom,
      });
  }
  return {
    visible,
    nearby: nearby.toSorted((a, b) => a.distance - b.distance).map((row) => row.index),
  };
}

export interface Moment {
  /** A gesture or its momentum is under way. */
  moving: boolean;
  /** The last unit on the screen, in document order. */
  lastVisible: number;
  /** Units that hold a selection or an open annotation. */
  held: ReadonlySet<number>;
}

/** Separates receiving a result from showing it, so that nothing under the
 * reader's eyes or finger moves. */
export class DisplayGate {
  private readonly pending = new Set<number>();

  /** Forgets changes of a document that is no longer shown. */
  clear() {
    this.pending.clear();
  }

  /** Adds changed units and returns those that may be drawn now. Call it with no
   * units when a gesture or a selection ends. */
  release(changed: Iterable<number>, now: Moment): number[] {
    for (const index of changed) this.pending.add(index);
    const free = [...this.pending]
      .filter((index) => !now.held.has(index) && (!now.moving || index > now.lastVisible))
      .toSorted((a, b) => a - b);
    for (const index of free) this.pending.delete(index);
    return free;
  }
}
