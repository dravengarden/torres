// One open document: the reader, what is shown, and when it may change. No React.
import type { ClientUnit } from "../../src/api.ts";
import { type ReaderStatus, TranslationReader } from "../../src/client.ts";
import { DisplayGate, type Extent, focusFor, type Viewport } from "../../src/viewport.ts";
import { HEADERS, TRANSLATIONS } from "./api.ts";
import { type Block, blocksOf, placeUnits, type Shown, shown } from "./blocks.ts";

export interface OpenDocument {
  /** Distinguishes documents; an edited text keeps it and raises the revision. */
  id: string;
  revision: number;
  name: string;
  source: string;
  mode: "progressive" | "lazy";
}

export interface SessionState {
  blocks: readonly Block[];
  shown: readonly Shown[];
  status: ReaderStatus;
  /** Units with a final result, those among them that were rejected, and all units. */
  done: number;
  rejected: number;
  total: number;
}

/** What only the page can measure. Extents are of blocks. */
export interface Screen {
  measure: () => { blocks: Extent[]; view: Viewport; moving: boolean; selected: number | null };
}

const QUIET_MS = 150;

export class Session {
  private readonly document: OpenDocument;
  private readonly changed: () => void;
  private readonly reader: TranslationReader;
  private readonly gate = new DisplayGate();
  private readonly raw: Omit<Block, "units">[];
  private blockOf: number[] = [];
  private screen: Screen | undefined;
  private quiet: ReturnType<typeof setTimeout> | undefined;
  state: SessionState;

  constructor(document: OpenDocument, changed: () => void) {
    this.document = document;
    this.changed = changed;
    this.raw = blocksOf(document.source);
    this.reader = new TranslationReader({
      url: TRANSLATIONS,
      headers: () => HEADERS,
      schedule: (run) => requestAnimationFrame(run),
      onUnits: (units) => this.planned(units),
      onRows: (indexes) => this.draw(indexes),
      onStatus: (status) => this.set({ status }),
    });
    const blocks = this.raw.map((block) => ({ ...block, units: [] }));
    this.state = {
      blocks,
      shown: blocks.map(({ source }) => ({ state: "waiting", text: source })),
      status: this.reader.status,
      ...this.count(),
      total: 0,
    };
  }

  open() {
    const { id, revision, name, source, mode } = this.document;
    this.reader.open({ library: "console", path: name, lineage: id, revision, source, mode });
  }

  close() {
    clearTimeout(this.quiet);
    this.reader.close();
  }

  attach(screen: Screen) {
    this.screen = screen;
    this.look();
  }

  /** Call on every scroll and resize. */
  look = () => {
    if (!this.screen) return;
    const { blocks, view } = this.screen.measure();
    const rows = blocks.flatMap(({ index, top, bottom }) =>
      (this.state.blocks[index]?.units ?? []).map((unit) => ({ index: unit, top, bottom })),
    );
    const focus = focusFor(rows, view);
    if (focus) this.reader.focus(focus);
    clearTimeout(this.quiet);
    // What waited for the gesture to end, and a focus that a fling skipped.
    this.quiet = setTimeout(() => {
      if (!focus) this.look();
      this.draw([]);
    }, QUIET_MS);
  };

  retry(blocks?: readonly number[]) {
    return this.reader.retranslate((blocks ?? []).flatMap((i) => this.state.blocks[i]!.units));
  }

  private planned(units: readonly ClientUnit[]) {
    this.gate.clear();
    const blocks = placeUnits(this.raw, units);
    this.blockOf = [];
    blocks.forEach((block, i) => block.units.forEach((unit) => (this.blockOf[unit] = i)));
    this.set({
      blocks,
      shown: blocks.map((block) => this.show(block)),
      total: units.length,
      ...this.count(),
    });
    this.look();
  }

  private draw(indexes: readonly number[]) {
    const seen = this.screen?.measure();
    const onScreen = seen?.blocks.filter(({ top }) => top < seen.view.top + seen.view.height) ?? [];
    const lastBlock = onScreen.at(-1)?.index ?? -1;
    const held = seen?.selected == null ? [] : (this.state.blocks[seen.selected]?.units ?? []);
    const free = this.gate.release(indexes, {
      moving: seen?.moving ?? false,
      lastVisible: this.state.blocks[lastBlock]?.units.at(-1) ?? -1,
      held: new Set(held),
    });
    const counts = this.count();
    if (!free.length) {
      if (counts.done !== this.state.done) this.set(counts);
      return;
    }
    const next = [...this.state.shown];
    for (const block of new Set(free.map((unit) => this.blockOf[unit]!)))
      next[block] = this.show(this.state.blocks[block]!);
    this.set({ shown: next, ...counts });
  }

  private show(block: Block): Shown {
    return shown(this.document.source, block, this.reader.units, (i) => this.reader.row(i));
  }

  private count() {
    const views = this.reader.units.map(({ index }) => this.reader.row(index).view);
    const rejected = views.filter((view) => view === "unverified" || view === "failed").length;
    return { rejected, done: rejected + views.filter((view) => view === "current").length };
  }

  private set(next: Partial<SessionState>) {
    this.state = { ...this.state, ...next };
    this.changed();
  }
}
