"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { cloudGeneratedFileSchema, type CloudGeneratedFile } from "@best/contracts";
import { useWorkspaceApi } from "../../../api";
import { LIBRARY_REMOVED } from "./api";
import { previewDocument, previewSource } from "./cloud-visualization-document";
import { HtmlPreview } from "../html-preview";

export function CloudVisualization({ file }: { file: CloudGeneratedFile }) {
  if (!cloudGeneratedFileSchema.safeParse(file).success || !/\.html$/i.test(file.name)) return null;
  return <Preview key={JSON.stringify([file.id, file.name, file.sizeBytes])} file={file} />;
}

function Preview({ file }: { file: CloudGeneratedFile }) {
  const { auth, api } = useWorkspaceApi();
  const [owner] = useState(() => auth.getSnapshot().user);
  const [source, show] = useState<string | null>();
  const [attempt, retry] = useState(0);
  const [gone, unavailable] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const { id, name, sizeBytes, kind } = file;

  useLayoutEffect(() => {
    const host = anchor.current;
    if (gone) return;
    if (!host) return;
    const controller = new AbortController();
    const { signal } = controller;
    const current = () => !signal.aborted && !!owner && auth.getSnapshot().user === owner;
    let observer: IntersectionObserver | undefined;
    let started = false;
    function revoke() {
      controller.abort();
      observer?.disconnect();
      unavailable(true);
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
  }, [api, auth, id, name, kind, sizeBytes, owner, attempt, gone]);

  return (
    <div ref={anchor}>
      <HtmlPreview name={name} source={
        source === undefined ? { kind: "loading" } :
        source ? { kind: "document", srcDoc: source } :
        { kind: "unavailable", retry: gone ? undefined : () => { show(undefined); retry(n => n + 1); } }
      } />
    </div>
  );
}
