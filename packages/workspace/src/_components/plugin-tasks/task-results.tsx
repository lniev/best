import { Button, IconButton } from "@best/ui/button";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { FeedbackState } from "../feedback";
import { readPage, type Page } from "./result-page";
import type { Actions } from "./task-display";
import styles from "./tasks.module.css";

type Props = { actions: Actions; taskId: string; close(): void };

export function TaskResults({ actions, taskId, close }: Props) {
  // Keep only the cursor trail. Each page, including Back, must be reauthorized.
  const [trail, setTrail] = useState<string[]>([]);
  const [page, setPage] = useState<Page>();
  const header = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    const request = new AbortController();
    header.current?.focus();
    void readPage(actions, taskId, trail.at(-1), request.signal, setPage);
    return () => request.abort();
  }, [actions, taskId, trail]);
  function move(next: string[]) {
    setPage(undefined);
    setTrail(next);
  }
  const data = page && "data" in page ? page.data : undefined;
  const next = data?.nextCursor;
  return (
    <section
      aria-label="本次计算结果"
      className={styles.results}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing && event.keyCode !== 229) {
          event.preventDefault();
          event.stopPropagation();
          close();
        }
      }}
    >
      <div className={styles.bar}>
        <h4 ref={header} tabIndex={-1}>
          计算结果 · 第 {trail.length + 1} 页
        </h4>
        <IconButton type="button" aria-label="关闭结果" onClick={close}><X aria-hidden /></IconButton>
      </div>
      {!page && <FeedbackState tone="loading" compact title="正在读取结果…" />}
      {page && "error" in page && (
        <FeedbackState tone="error" compact title={page.error} actions={page.retry && (
          <Button type="button" variant="outline" onClick={() => move([])}>重新读取首页</Button>
        )} />
      )}
      {data && (
        <>
          {data.items.length ? (
            <div
              className={styles.table}
              tabIndex={0}
              role="region"
              aria-label="平方计算表"
            >
              <table>
                <thead>
                  <tr>
                    <th scope="col">序号</th>
                    <th scope="col">平方值</th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((item) => (
                    <tr key={item.index}>
                      <td>{item.index}</td>
                      <td>{item.square}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p role="status">本页没有结果。</p>
          )}
          <div className={styles.bar}>
            <Button
              type="button"
              variant="ghost"
              disabled={!trail.length}
              onClick={() => move(trail.slice(0, -1))}
            >
              <ChevronLeft aria-hidden />
              上一页
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={!next}
              onClick={() => next && move([...trail, next])}
            >
              下一页
              <ChevronRight aria-hidden />
            </Button>
          </div>
        </>
      )}
    </section>
  );
}
