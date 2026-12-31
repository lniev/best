import { WidgetType } from "@codemirror/view";
import type { EditorView } from "@codemirror/view";
import styles from "./inline-widget.module.css";
import type { GuideFile } from "./rows";

export type InlineActions = {
  toggle(index: number): void;
  ask(index: number): void;
};

type GuideNote = GuideFile["notes"][number];

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function sameText(a: string | undefined, b: string | undefined): boolean {
  if (a == null || b == null) return false;
  const na = normalizeText(a);
  const nb = normalizeText(b);
  return na !== "" && na === nb;
}

function lineLabel(oldLine: number | undefined, note: GuideNote): string {
  const start = Math.round(note.line);
  const end = typeof note.endLine === "number" ? Math.round(note.endLine) : start;
  const span = Math.max(0, Math.abs(end - start));
  if (oldLine != null && Number.isFinite(oldLine)) {
    const last = Math.round(oldLine);
    const first = Math.max(1, last - span);
    return first === last ? `L${last}` : `L${first}–${last}`;
  }
  return span > 0 ? `L${start}–${start + span}` : `L${start}`;
}

/** 真实的行间批注块：不写入文档，不干扰代码选区与复制。 */
export class InlineNote extends WidgetType {
  private readonly note: GuideNote;
  private readonly index: number;
  private readonly expanded: boolean;
  private readonly selected: boolean;
  private readonly oldLine: number | undefined;
  private readonly actions: InlineActions;

  constructor(
    note: GuideNote,
    index: number,
    expanded: boolean,
    selected: boolean,
    oldLine: number | undefined,
    actions: InlineActions,
  ) {
    super();
    this.note = note;
    this.index = index;
    this.expanded = expanded;
    this.selected = selected;
    this.oldLine = oldLine;
    this.actions = actions;
  }

  eq(other: WidgetType): boolean {
    if (!(other instanceof InlineNote)) return false;
    return (
      this.index === other.index &&
      this.expanded === other.expanded &&
      this.selected === other.selected &&
      this.oldLine === other.oldLine &&
      this.note.line === other.note.line &&
      this.note.endLine === other.note.endLine &&
      this.note.title === other.note.title &&
      this.note.body === other.note.body &&
      this.note.detail === other.note.detail &&
      this.actions === other.actions
    );
  }

  ignoreEvent(): boolean {
    return true;
  }

  // Keep the keyboard focus on the toggle when CodeMirror replaces the
  // annotation block. Pointer clicks intentionally keep the code selection.
  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const trigger = dom.querySelector("button[aria-expanded]");
    if (!trigger || trigger !== dom.ownerDocument.activeElement ||
        dom.dataset.guideNote !== String(this.index)) return false;
    const next = this.toDOM(view);
    const head = dom.firstElementChild;
    if (!head || !next.firstElementChild) return false;
    const replacement = next.querySelector("button[aria-expanded]");
    if (!replacement) return false;
    trigger.setAttribute("aria-expanded", String(this.expanded));
    trigger.setAttribute("title", replacement.getAttribute("title") ?? "");
    dom.dataset.expanded = String(this.expanded);
    dom.dataset.selected = String(this.selected);
    while (head.nextSibling) head.nextSibling.remove();
    dom.append(...Array.from(next.children).slice(1));
    view.requestMeasure();
    return true;
  }

  toDOM(view: EditorView): HTMLElement {
    const doc = view.dom.ownerDocument;
    const index = this.index;
    const note = this.note;
    const actions = this.actions;

    const root = doc.createElement("div");
    root.className = styles.root ?? "";
    root.setAttribute("data-guide-note", String(index));
    root.setAttribute("data-expanded", String(this.expanded));
    root.setAttribute("data-selected", String(this.selected));

    const head = doc.createElement("div");
    head.className = styles.head ?? "";

    const summary = doc.createElement("button");
    summary.type = "button";
    summary.className = styles.summary ?? "";
    summary.setAttribute("aria-expanded", String(this.expanded));
    summary.title = this.expanded ? "收起批注" : "展开批注";

    const onDown = (event: Event) => {
      // 阻止默认行为会抢走焦点/改选区，但不取消 click。
      event.preventDefault();
      event.stopPropagation();
    };
    const bind = (el: HTMLElement) => {
      el.addEventListener("mousedown", onDown);
      el.addEventListener("pointerdown", onDown);
    };

    const arrow = doc.createElement("span");
    arrow.className = styles.arrow ?? "";
    arrow.setAttribute("aria-hidden", "true");

    const seq = doc.createElement("span");
    seq.className = styles.seq ?? "";
    seq.textContent = `#${index + 1}`;

    const title = doc.createElement("span");
    title.className = styles.title ?? "";
    title.textContent = note.title;

    const lines = doc.createElement("span");
    lines.className = styles.lines ?? "";
    lines.textContent = lineLabel(this.oldLine, note);

    summary.append(arrow, seq, title, lines);
    bind(summary);
    summary.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      actions.toggle(index);
    });

    const ask = doc.createElement("button");
    ask.type = "button";
    ask.className = styles.ask ?? "";
    ask.textContent = "追问 AI";
    bind(ask);
    ask.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      actions.ask(index);
    });

    head.append(summary, ask);
    root.append(head);

    const body = note.body;
    if (this.expanded && body.trim() !== "") {
      const p = doc.createElement("div");
      p.className = styles.body ?? "";
      p.textContent = body;
      root.append(p);
    }

    const detail = note.detail;
    if (
      this.expanded &&
      typeof detail === "string" &&
      detail.trim() !== "" &&
      !sameText(detail, body)
    ) {
      const details = doc.createElement("details");
      details.className = styles.detail ?? "";
      details.addEventListener("toggle", () => {
        view.requestMeasure();
      });
      const ds = doc.createElement("summary");
      ds.className = styles.detailSummary ?? "";
      ds.textContent = "深入了解";
      const db = doc.createElement("div");
      db.className = styles.detailBody ?? "";
      db.textContent = detail;
      details.append(ds, db);
      root.append(details);
    }

    return root;
  }
}
