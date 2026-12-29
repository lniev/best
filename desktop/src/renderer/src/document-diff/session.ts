export type DisplayRange = Readonly<{ after: number; count: number }>;
export type DisplayRow = Readonly<{
  change: number;
  kind: "insert" | "delete" | "replace";
  original: DisplayRange;
  revision: DisplayRange;
  side: "original" | "revision";
  line: number;
  continued: boolean;
  text: string;
  ending: "LF" | "CRLF" | "none" | null;
}>;
export type DisplayPage = Readonly<{
  header: Readonly<{
    changes: number;
    originalLines: number;
    revisionLines: number;
    originalChangedLines: number;
    revisionChangedLines: number;
  }>;
  rows: readonly DisplayRow[];
  hasNext: boolean;
}>;

export type SaveOutcome = "saved" | "cancelled" | "refused" | "failed" | "unknown";

// One trusted opening. The owner rechecks every read and aborts this local
// signal on clear, loss of authority or replacement, even during a pending read.
export type DiffViewHost = Readonly<{
  signal: AbortSignal;
  read(direction: "first" | "previous" | "next"): Promise<DisplayPage>;
  saveAs(): Promise<SaveOutcome>;
  back(): void;
}>;

export type ViewState =
  | { status: "loading" | "failed" | "expired" }
  | { status: "ready"; page: DisplayPage; number: number; save?: "pending" | SaveOutcome };

export function createViewSession(host: DiffViewHost, flush: (clear: () => void) => void) {
  const { signal } = host;
  let state: ViewState = { status: signal.aborted ? "expired" : "loading" };
  let notify: (() => void) | undefined;
  let returned = false;
  let uncertain = false;
  let generation = 0;

  function update(next: ViewState) {
    state = next;
    notify?.();
  }
  function expire() {
    flush(() => update({ status: "expired" }));
  }
  function live() {
    return !!notify && !returned && !signal.aborted;
  }
  async function load(direction: "first" | "previous" | "next", number: number) {
    const pending = { status: "loading" } as const;
    update(pending);
    if (!live()) return;
    try {
      const page = await host.read(direction);
      if (!live() || state !== pending) return;
      const h = page.header;
      const counts = [
        h.changes,
        h.originalLines,
        h.revisionLines,
        h.originalChangedLines,
        h.revisionChangedLines,
      ];
      const valid =
        counts.every((n) => Number.isSafeInteger(n) && n >= 0) &&
        h.originalChangedLines <= h.originalLines &&
        h.revisionChangedLines <= h.revisionLines &&
        typeof page.hasNext === "boolean" &&
        Array.isArray(page.rows) &&
        (h.changes === 0
          ? number === 1 &&
            !page.hasNext &&
            !page.rows.length &&
            h.originalLines === h.revisionLines &&
            !h.originalChangedLines &&
            !h.revisionChangedLines
          : page.rows.length > 0 && page.rows.length <= 64);
      if (valid) {
        update({ status: "ready", page, number, save: uncertain ? "unknown" : undefined });
        return;
      }
    } catch {
      // Never expose host exceptions or mistake a failed read for equal files.
    }
    if (live() && state === pending) update({ status: "failed" });
  }

  return {
    snapshot: () => state,
    subscribe(listener: () => void) {
      const current = ++generation;
      notify = listener;
      if (signal.aborted || returned) state = { status: "expired" };
      else {
        signal.addEventListener("abort", expire, { once: true });
        // Strict Mode may release the first subscription before the first read.
        queueMicrotask(() => {
          if (generation === current && live()) void load("first", 1);
        });
      }
      return () => {
        signal.removeEventListener("abort", expire);
        notify = undefined;
        state = { status: "expired" };
      };
    },
    move(direction: "previous" | "next") {
      if (!live() || state.status !== "ready" || state.save === "pending") return;
      const forward = direction === "next";
      if (forward ? state.page.hasNext : state.number > 1)
        return load(direction, state.number + (forward ? 1 : -1));
    },
    async saveAs() {
      if (!live() || uncertain || state.status !== "ready" || state.save === "pending") return;
      const current = generation;
      update({ ...state, save: "pending" });
      if (!live()) return;
      let outcome: SaveOutcome;
      try {
        outcome = await host.saveAs();
      } catch {
        outcome = "unknown";
      }
      if (live() && generation === current && state.status === "ready") {
        uncertain = outcome === "unknown";
        update({ ...state, save: outcome });
      }
    },
    back() {
      if (returned || !notify) return;
      returned = true;
      expire();
      host.back();
    },
  };
}
