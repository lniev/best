/// <reference types="vite/client" />
import { Button } from "@best/ui/button";
import { useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import {
  createViewSession,
  type DiffViewHost,
  type DisplayPage,
  type DisplayRange,
  type DisplayRow,
} from "./session";
import styles from "./view.module.css";

const labels = { insert: "新增", delete: "删除", replace: "修改" };
const notice = {
  pending: "正在另存…",
  saved: "差异文本已保存。",
  cancelled: "已取消另存。",
  refused: "当前无法另存差异文本。",
  failed: "另存失败，未保存差异文本。",
  unknown: "无法确认是否已保存，请先检查保存位置。",
};
const message = {
  loading: "正在读取对比结果…",
  expired: "结果已清除或查看权限已失效。",
  failed: "无法读取对比结果，请返回任务详情后重新打开。",
};

function range({ after, count }: DisplayRange) {
  if (!count) return after ? "第 " + after + " 行后（空）" : "文首（空）";
  return "第 " + (after + 1) + (count === 1 ? "" : "–" + (after + count)) + " 行";
}

function Change({ rows }: { rows: DisplayRow[] }) {
  const first = rows[0];
  const continued =
    first.continued ||
    first.line > first[first.side].after + 1 ||
    (first.side === "revision" && first.original.count > 0);
  return (
    <section className={styles.change}>
      <header>
        <h4>
          第 {first.change} 段 · {labels[first.kind]}
          {continued && "（续）"}
        </h4>
        <span>原版{range(first.original)}</span>
        <span>新版{range(first.revision)}</span>
      </header>
      {rows.map(({ side, line, continued, ending, text }) => (
        <div className={styles.row} data-side={side} key={side + line}>
          <span className={styles.number}>
            {side === "original" ? "− 原版" : "+ 新版"} {line}
            {continued && "（续行）"}
          </span>
          <div>
            {text ? <code dir="auto">{text}</code> : <em>空行</em>}
            <span className={styles.ending}>
              {ending === null ? "下页续" : ending === "none" ? "末尾无换行" : ending}
            </span>
          </div>
        </div>
      ))}
    </section>
  );
}

export function DiffPageContent({ page }: { page: DisplayPage }) {
  const { header, rows } = page;
  const groups: DisplayRow[][] = [];
  for (const row of rows) {
    const last = groups.at(-1);
    if (last?.[0].change === row.change) last.push(row);
    else groups.push([row]);
  }
  return (
    <>
      <div className={styles.summary}>
        <h3>{header.changes ? "共 " + header.changes + " 段差异" : "未发现差异"}</h3>
        <span>
          原版 {header.originalLines} 行，涉及 {header.originalChangedLines} 行
        </span>
        <span>
          新版 {header.revisionLines} 行，涉及 {header.revisionChangedLines} 行
        </span>
      </div>
      {groups.length > 0 && (
        <div className={styles.legend}>
          <span>\s 空格</span>
          <span>\t 制表符</span>
          <span>\\ 反斜杠</span>
          <span>\u{"{十六进制}"} 其他空白、控制或格式字符</span>
          <span>LF / CRLF 换行</span>
        </div>
      )}
      {groups.map((group) => (
        <Change key={group[0].change} rows={group} />
      ))}
    </>
  );
}

export function DocumentDiffView({
  host,
  saveUnavailable,
}: {
  host: DiffViewHost;
  saveUnavailable?: string;
}) {
  const view = useMemo(() => createViewSession(host, flushSync), [host]);
  const state = useSyncExternalStore(view.subscribe, view.snapshot);
  const title = useRef<HTMLHeadingElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const ready = state.status === "ready" ? state : undefined;
  const saving = ready?.save === "pending";

  useLayoutEffect(() => {
    title.current?.focus({ preventScroll: true });
  }, [view]);
  useLayoutEffect(() => {
    if (body.current) body.current.scrollTop = 0;
  }, [ready?.number, state.status]);
  useLayoutEffect(() => {
    // A disabled or removed action can leave Escape and scrolling without a target.
    const region = body.current;
    if (region && region.ownerDocument.activeElement === region.ownerDocument.body)
      region.focus({ preventScroll: true });
  }, [state.status, saving]);

  return (
    <section
      className={styles.view}
      aria-label="文档对比结果"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing)
          return;
        event.preventDefault();
        event.stopPropagation();
        view.back();
      }}
    >
      <header className={styles.bar}>
        <Button variant="ghost" size="sm" type="button" onClick={view.back} aria-label="返回任务详情">
          <span aria-hidden>←</span> 返回
        </Button>
        <h2 ref={title} tabIndex={-1}>
          文档对比
        </h2>
        {saveUnavailable ? (
          <span aria-hidden />
        ) : (
          <Button variant="outline" size="sm"
            type="button"
            disabled={!ready || saving || ready.save === "unknown"}
            onClick={(event) => {
              if (event.isTrusted) void view.saveAs();
            }}
          >
            另存为…
          </Button>
        )}
      </header>
      {ready && saveUnavailable && (
        <div className={styles.notice} role="status">
          {saveUnavailable}
        </div>
      )}
      {ready?.save && (
        <div role="status" className={styles.notice}>
          {notice[ready.save]}
        </div>
      )}
      <div
        ref={body}
        className={styles.body}
        role="region"
        aria-label="对比内容"
        tabIndex={0}
        aria-busy={state.status === "loading"}
      >
        {state.status === "ready" ? (
          <DiffPageContent page={state.page} />
        ) : (
          <div className={styles.empty} role="status">
            {message[state.status]}
          </div>
        )}
      </div>
      {ready && (ready.number > 1 || ready.page.hasNext) && (
        <nav aria-label="差异翻页" className={styles.bar}>
          <Button variant="outline" size="sm"
            type="button"
            disabled={saving || ready.number === 1}
            onClick={() => void view.move("previous")}
          >
            上一页
          </Button>
          <span role="status">第 {ready.number} 页</span>
          <Button variant="outline" size="sm"
            type="button"
            disabled={saving || !ready.page.hasNext}
            onClick={() => void view.move("next")}
          >
            下一页
          </Button>
        </nav>
      )}
    </section>
  );
}
