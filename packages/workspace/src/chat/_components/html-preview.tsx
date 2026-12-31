"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { CodeXml, Minimize2, Maximize2, RotateCcw } from "lucide-react";
import { Button, IconButton } from "@best/ui/button";
import { ManagementNotice } from "../../_components/management";
import css from "./html-preview.module.css";

type Source =
  | { kind: "project"; url: string }
  | { kind: "document"; srcDoc: string }
  | { kind: "loading" }
  | { kind: "unavailable"; retry?: () => void };

type Props = { name: string; source: Source; density?: "compact" | "inherit" };

// Only the desktop host supplies the isolated, project-authorized URL.
// A cloud snapshot is always embedded without scripts or same-origin access.
export function HtmlPreview({ name, source, density = "compact" }: Props) {
  const [expanded, expand] = useState(false);
  const [revision, reset] = useState(0);
  const project = source.kind === "project";
  const ready = project || source.kind === "document";
  return (
    <section className={css.preview} aria-label={"HTML 预览 " + name}
      data-html-preview={source.kind} data-density={density === "inherit" ? undefined : density}
      aria-busy={source.kind === "loading"}>
      <header className={css.bar}>
        <CodeXml aria-hidden />
        <bdi title={name}>{name}</bdi>
        {ready && (
          <>
            <IconButton type="button" title="重置预览" aria-label={"重置 " + name + " 预览"}
              onClick={() => reset(n => n + 1)}>
              <RotateCcw aria-hidden />
            </IconButton>
            <Button type="button" variant="ghost" aria-expanded={expanded} onClick={() => expand(!expanded)}>
              {expanded ? <Minimize2 aria-hidden /> : <Maximize2 aria-hidden />}
              {expanded ? "收起" : "展开"}
            </Button>
          </>
        )}
      </header>
      {source.kind === "loading" ? (
        <div className={css.loading} role="status">正在加载预览…</div>
      ) : source.kind === "unavailable" ? (
        <ManagementNotice tone="warning" className={css.issue} actions={source.retry &&
          <Button type="button" variant="outline" onClick={source.retry}>重试</Button>}>
          预览不可用，请检查文件和访问权限。
        </ManagementNotice>
      ) : (
        <>
          {project ? (
            <ProjectFrame key={source.url + ":" + revision} url={source.url} name={name} expanded={expanded} />
          ) : (
            <iframe key={revision} className={css.frame} title={name + " · 静态预览"}
              data-expanded={expanded} sandbox="" referrerPolicy="no-referrer" srcDoc={source.srcDoc} />
          )}
          <p className={css.policy}>{project ? "项目交互预览 · 已隔离网络与本机接口" : "静态预览 · 已禁用脚本和外部资源"}</p>
        </>
      )}
    </section>
  );
}

function ProjectFrame({ url, name, expanded }: { url: string; name: string; expanded: boolean }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(280);
  useLayoutEffect(() => {
    function receive(event: MessageEvent) {
      if (!frame.current || event.source !== frame.current.contentWindow || event.origin !== "null") return;
      if (event.data?.type !== "best-preview-height") return;
      const next = event.data.height;
      if (Number.isFinite(next)) setHeight(Math.min(800, Math.max(30, Math.ceil(next))));
    }
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, []);
  return (
    <iframe ref={frame} title={"交互预览 · " + name} className={css.frame}
      sandbox="allow-scripts" referrerPolicy="no-referrer" loading="lazy"
      data-expanded={expanded} height={height} src={url} />
  );
}
