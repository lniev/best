/// <reference types="vite/client" />
import { parsePatch, type StructuredPatchHunk } from "diff";
import { Columns2, Rows2 } from "lucide-react";
import { useMemo, useState } from "react";
import { display } from "./review";
import styles from "./review.module.css";

type Line = {
  before?: number;
  after?: number;
  text: string;
  noNewline?: boolean;
};
type Pair = { left?: Line; right?: Line };
type Counts = { additions?: number; deletions?: number };

// Orca 1.4.214 right-sidebar/source-control/listing/diff-line-counts.tsx
// and editor/combined-diff/review-controls/combined-diff-toolbar.tsx.
// MIT, desktop/third-party/orca-LICENSE.txt.
export function DiffLineCounts({ additions, deletions }: Counts) {
  if (additions === undefined && deletions === undefined) return null;
  const labels = [
    additions !== undefined && "新增 " + additions + " 行",
    deletions !== undefined && "删除 " + deletions + " 行",
  ].filter(Boolean);
  return (
    <span className={styles.counts}>
      <span className="sr-only">{labels.join("，")}</span>
      {additions !== undefined && (
        <span aria-hidden className={styles.added}>
          +{additions}
        </span>
      )}
      {deletions !== undefined && (
        <span aria-hidden className={styles.deleted}>
          −{deletions}
        </span>
      )}
    </span>
  );
}

export function DiffMode({
  split,
  toggle,
}: {
  split: boolean;
  toggle(): void;
}) {
  const label = split ? "逐行显示" : "并排显示";
  return (
    <button type="button" title={label} aria-label={label} onClick={toggle}>
      {split ? (
        <Rows2 size={15} aria-hidden />
      ) : (
        <Columns2 size={15} aria-hidden />
      )}
      <span className={styles.modeLabel}>{split ? "逐行" : "并排"}</span>
    </button>
  );
}

export function parseDiff(patch: string) {
  try {
    const files = parsePatch(patch);
    const file = files[0];
    if (files.length !== 1 || !file.hunks.length) return null;
    let additions = 0;
    let deletions = 0;
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line[0] === "+") additions++;
        if (line[0] === "-") deletions++;
      }
    }
    return { hunks: file.hunks, additions, deletions };
  } catch {
    // Preserve metadata-only or unsupported patches as inert text.
    return null;
  }
}

function hunkLines(hunk: StructuredPatchHunk) {
  const lines: Line[] = [];
  let before = hunk.oldStart;
  let after = hunk.newStart;
  for (const raw of hunk.lines) {
    const last = lines.at(-1);
    if (raw[0] === "\\") {
      if (last) last.noNewline = true;
      continue;
    }
    lines.push({
      before: raw[0] !== "+" ? before++ : undefined,
      after: raw[0] !== "-" ? after++ : undefined,
      text: display(raw.slice(1).replace(/\r$/, "")),
    });
  }
  return lines;
}

// Match removed and added lines within one edit only. Each context line
// starts a new pair, even when the previous edit has unequal side lengths.
function align(lines: Line[]) {
  const pairs: Pair[] = [];
  let left = 0;
  let right = 0;
  for (const line of lines) {
    if (line.before !== undefined && line.after !== undefined) {
      pairs.push({ left: line, right: line });
      left = right = pairs.length;
    } else if (line.before !== undefined) {
      (pairs[left++] ??= {}).left = line;
    } else {
      (pairs[right++] ??= {}).right = line;
    }
  }
  return pairs;
}

function Cell({ line, side }: { line?: Line; side?: "left" | "right" }) {
  if (!line) return <div className={styles.blank} aria-hidden />;
  const mark =
    line.before === undefined ? "+" : line.after === undefined ? "-" : " ";
  return (
    <div className={styles.cell} data-mark={mark}>
      {side !== "right" && <span aria-hidden>{line.before}</span>}
      {side !== "left" && <span aria-hidden>{line.after}</span>}
      <span aria-hidden>{mark}</span>
      <code>
        {line.text}
        {line.noNewline && <em>行末无换行</em>}
      </code>
    </div>
  );
}

function Hunk({ hunk, split }: { hunk: StructuredPatchHunk; split: boolean }) {
  const [limit, show] = useState(400);
  const lines = useMemo(() => hunkLines(hunk), [hunk]);
  const pairs = useMemo(
    () => (split ? align(lines) : undefined),
    [split, lines],
  );
  const length = pairs?.length ?? lines.length;
  const oldStart = hunk.oldLines ? hunk.oldStart : hunk.oldStart - 1;
  const newStart = hunk.newLines ? hunk.newStart : hunk.newStart - 1;
  return (
    <details className={styles.hunk} open>
      <summary>
        @@ -{oldStart},{hunk.oldLines} +{newStart},{hunk.newLines} @@
      </summary>
      {pairs
        ? pairs.slice(0, limit).map(({ left, right }, index) => (
            <div key={index} className={styles.pair}>
              <Cell line={left} side="left" />
              <Cell line={right} side="right" />
            </div>
          ))
        : lines
            .slice(0, limit)
            .map((line, index) => <Cell key={index} line={line} />)}
      {length > limit && (
        <button type="button" onClick={() => show(limit + 400)}>
          继续显示 · 还有 {length - limit} 行
        </button>
      )}
    </details>
  );
}

export function Patch({
  patch,
  split,
  showCounts,
}: {
  patch: string;
  split: boolean;
  showCounts: boolean;
}) {
  const parsed = useMemo(() => parseDiff(patch), [patch]);
  const [limit, show] = useState(40);
  if (!patch.trim())
    return <p className={styles.note}>当前没有可显示的文本差异。</p>;
  if (!parsed) return <pre className={styles.raw}>{display(patch)}</pre>;
  return (
    <div className={styles.patch} data-split={split}>
      {showCounts && (
        <div className={styles.totals}>
          <DiffLineCounts {...parsed} />
        </div>
      )}
      {split && (
        <div className={styles.pair}>
          <span>修改前</span>
          <span>修改后</span>
        </div>
      )}
      {parsed.hunks.slice(0, limit).map((hunk, index) => (
        <Hunk key={index} hunk={hunk} split={split} />
      ))}
      {parsed.hunks.length > limit && (
        <button type="button" onClick={() => show(limit + 40)}>
          显示更多变更段
        </button>
      )}
    </div>
  );
}
