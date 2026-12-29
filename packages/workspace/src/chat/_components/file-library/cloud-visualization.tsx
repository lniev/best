"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { cloudGeneratedFileSchema, type CloudGeneratedFile } from "@best/contracts";
import { useWorkspaceApi } from "../../../api";
import { LIBRARY_REMOVED } from "./api";
import { previewDocument, previewSource } from "./cloud-visualization-document";
import styles from "./cloud-visualization.module.css";

export function CloudVisualization({ file }: { file: CloudGeneratedFile }) {
  if (!cloudGeneratedFileSchema.safeParse(file).success || !/\.html$/i.test(file.name)) return null;
  return <Preview key={JSON.stringify([file.id, file.name, file.sizeBytes])} file={file} />;
}

function Preview({ file }: { file: CloudGeneratedFile }) {
  const { auth, api } = useWorkspaceApi();
  const [owner] = useState(() => auth.getSnapshot().user);
  const [source, show] = useState<string | null>();
  const [expanded, expand] = useState(false);
  const anchor = useRef<HTMLElement>(null);
  const { id, name, sizeBytes, kind } = file;

  useLayoutEffect(() => {
    const host = anchor.current;
    if (!host) return;
    const controller = new AbortController();
    const { signal } = controller;
    const current = () => !signal.aborted && !!owner && auth.getSnapshot().user === owner;
    let observer: IntersectionObserver | undefined;
    let started = false;
    function revoke() {
      controller.abort();
      observer?.disconnect();
      show(null);
    }
    function removed(event: Event) {
      if ((event as CustomEvent<unknown>).detail === id) revoke();
    }
    async function load() {
      if (started || !current()) return;
      started = true;
      observer?.disconnect();
      try {
        const data = await api.getCloudFile(id, { baseUrl: window.location.origin, signal });
        if (!current()) return;
        const text = previewSource({ id, name, kind, sizeBytes }, data);
        show(text ? previewDocument(text) : null);
      } catch {
        if (current()) show(null);
      }
    }
    const unsubscribe = auth.subscribe(() => {
      if (!current()) revoke();
    });
    window.addEventListener(LIBRARY_REMOVED, removed);
    if (!current()) revoke();
    else if (typeof IntersectionObserver === "undefined") void load();
    else {
      observer = new IntersectionObserver((entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void load();
      });
      observer.observe(host);
    }
    return () => {
      controller.abort();
      observer?.disconnect();
      unsubscribe();
      window.removeEventListener(LIBRARY_REMOVED, removed);
    };
  }, [api, auth, id, name, kind, sizeBytes, owner]);

  return (
    <section ref={anchor} className={styles.preview} aria-label={"HTML 预览 " + name} aria-busy={source === undefined}>
      {source ? (
        <>
          <header>
            <span>静态预览 · 已禁用脚本和外部资源</span>
            <button type="button" aria-expanded={expanded} onClick={() => expand(!expanded)}>
              {expanded ? "收起" : "展开"}
            </button>
          </header>
          <iframe
            sandbox=""
            referrerPolicy="no-referrer"
            title={name + " · 静态预览"}
            data-expanded={expanded}
            srcDoc={source}
          />
        </>
      ) : (
        <span role="status">{source === null ? "预览不可用，请检查文件和访问权限。" : "正在加载预览…"}</span>
      )}
    </section>
  );
}
