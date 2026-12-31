import { createElement, type ReactNode } from "react";
import type { ChatLinkResult } from "@best/contracts";
import { Button } from "@best/ui/button";
import {
  ArrowUpRight, ChevronRight, Expand, FileCode2, Folder, Image, Layers, Play, SquareTerminal,
} from "lucide-react";
import { fileExtension, fileIcon, formatBytesOneDecimal } from "./file-library/file-kind";
import css from "./quick-link.module.css";

export { WebLinkLabel } from "./web-link-label";

function details(info: ChatLinkResult) {
  return [
    fileExtension(info.path),
    info.pages && info.pages + " 页",
    info.bytes !== undefined && formatBytesOneDecimal(info.bytes),
  ].filter(Boolean).join(" · ");
}

function LocalLabel({ caption, info, compact }: {
  caption: string;
  info: ChatLinkResult;
  compact: boolean;
}) {
  const { path, kind, thumbnail, line, column } = info;
  const names = path.split("/");
  const name = names.at(-1) || path;
  const label = <bdi className={css.name}>{caption || name}</bdi>;
  switch (kind) {
    case "image":
      return (
        <>
          {thumbnail && !compact ? <img src={thumbnail} alt="" /> : <Image aria-hidden />}
          {label}
          {!compact && <Expand aria-hidden className={css.small} />}
        </>
      );
    case "document": {
      const Icon = fileIcon(name);
      return (
        <>
          {createElement(Icon, { "aria-hidden": true })}
          {compact ? label : (
            <>
              <span className={css.document}>{label}<small>{details(info)}</small></span>
              <ArrowUpRight className={css.small} aria-hidden />
            </>
          )}
        </>
      );
    }
    case "code":
      return (
        <>
          <FileCode2 aria-hidden />
          <bdi className={css.name}>{name}{line && <span>:{line}{column ? ":" + column : ""}</span>}</bdi>
        </>
      );
    case "folder":
      return (
        <>
          <Folder aria-hidden />
          {!compact && names.length > 1 && (
            <>
              <bdi className={css.parent}>{names.at(-2)}</bdi>
              <ChevronRight className={css.small} aria-hidden />
            </>
          )}
          <bdi className={css.name}>{name}</bdi>
        </>
      );
    case "app": {
      const script = /\.command$/i.test(path);
      const Icon = script ? SquareTerminal : Layers;
      return (
        <>
          <Icon aria-hidden />
          <bdi className={css.name}>{(caption || name).replace(/\.app$/i, "")}</bdi>
          {!compact && <span className={css.start}><Play aria-hidden />{script ? "运行脚本" : "启动"}</span>}
        </>
      );
    }
  }
}

export function FileShortcut({
  href, info, label, standalone, children, onOpen, disabled, busy,
}: {
  href: string;
  info?: ChatLinkResult;
  label?: string;
  standalone?: boolean;
  children?: ReactNode;
  onOpen(): void;
  disabled?: boolean;
  busy?: boolean;
}) {
  const compact = !!info && !standalone;
  const caption = label && label !== href ? label : "";
  const title = info
    ? [info.path, info.line, info.column].filter(Boolean).join(":") +
      (compact && info.kind === "document" ? " · " + details(info) : "") +
      (info.kind === "app" ? (/\.command$/i.test(info.path) ? " · 运行脚本" : " · 启动") : "")
    : href;
  return (
    <Button type="button" variant="ghost" className={css.quick}
      data-chat-link={info?.kind ?? "local"} data-inline-file={compact || undefined}
      aria-busy={busy} title={title} onClick={onOpen} disabled={disabled || busy}>
      {info ? <LocalLabel caption={caption} info={info} compact={compact} /> : children || label || href}
    </Button>
  );
}
