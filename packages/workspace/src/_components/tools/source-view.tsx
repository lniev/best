"use client";

import { lazy, Suspense, useMemo, useState } from "react";
import { Button } from "@best/ui/button";
import { ToolToolbar } from "../tool-panel";
import CodeEditor from "./editor";
import { DiffMode, Patch } from "./review";
import { sourceKind } from "./source-kind";
import styles from "./source-view.module.css";

const GuideFile = lazy(() => import("../code-guide/guide-file"));

export default function SourceView({ name, text, onQuote }: { name: string; text: string; onQuote?(text: string): void }) {
  const [split, setSplit] = useState(false);
  const [original, setOriginal] = useState(false);
  const patch = sourceKind(name) === "diff";
  const buffer = useMemo(() => {
    const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    return { source: { doc: text.slice(bom.length), bom, eol } };
  }, [text]);
  return (
    <div className={styles.source} data-source-view="" data-density="compact">
      {/\.guide\.json$/i.test(name) ? (
        <Suspense fallback={<p role="status">正在读取导读…</p>}>
          <GuideFile name={name} text={text} onQuote={onQuote} />
        </Suspense>
      ) : patch && !original ? (
        <>
          <ToolToolbar actions={
            <>
              <DiffMode split={split} toggle={() => setSplit(!split)} />
              <Button type="button" variant="ghost" onClick={() => setOriginal(true)}>查看原文</Button>
            </>
          }>
            <bdi title={name}>{name}</bdi>
          </ToolToolbar>
          <div className={styles.diff}>
            <Patch patch={text} split={split} />
          </div>
        </>
      ) : (
        <CodeEditor path={name} buffer={buffer} actions={patch &&
          <Button type="button" variant="ghost" onClick={() => setOriginal(false)}>查看差异</Button>
        } />
      )}
    </div>
  );
}
