"use client";

import { useEffect, useRef, useState } from "react";
import ui from "./mcp-directory.module.css";

export function McpAppData({
  desktop,
  count,
  disabled,
  clear,
}: {
  desktop: boolean;
  count?: number;
  disabled: boolean;
  clear(): Promise<boolean>;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const actionRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const pendingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!confirming) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !pendingRef.current) {
        setConfirming(false);
        setMessage("");
        requestAnimationFrame(() => actionRef.current?.focus());
      }
    };
    window.addEventListener("keydown", onKey);
    const frame = requestAnimationFrame(() => cancelRef.current?.focus());
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("keydown", onKey);
    };
  }, [confirming]);

  const toggle = () => {
    const next = !confirming;
    setConfirming(next);
    setMessage("");
    if (!next) requestAnimationFrame(() => actionRef.current?.focus());
  };

  const cancel = () => {
    if (pendingRef.current) return;
    setConfirming(false);
    setMessage("");
    requestAnimationFrame(() => actionRef.current?.focus());
  };

  const confirm = () => {
    if (pendingRef.current || disabled) return;
    pendingRef.current = true;
    setBusy(true);
    setMessage("");
    let task: Promise<boolean>;
    try {
      task = clear();
    } catch {
      task = Promise.resolve(false);
    }
    void Promise.resolve(task)
      .catch(() => false)
      .then((ok) => {
        pendingRef.current = false;
        if (!mountedRef.current) return;
        setBusy(false);
        setConfirming(false);
        setMessage(ok ? "已清除应用数据" : "清除失败，请重试");
        requestAnimationFrame(() => actionRef.current?.focus());
      });
  };

  const description =
    desktop && count !== undefined && count > 0
      ? `清除当前账号的 MCP 应用站点数据和临时工具缓存（含 ${count} 个隔离页面）`
      : desktop
        ? "清除当前账号的 MCP 应用站点数据和临时工具缓存"
        : "清除当前页的 MCP 应用数据和工具详情";
  const effect = desktop
    ? "清除会关闭当前账号的 MCP 应用和临时连接，保留启用和授权，后续按需重连。"
    : "清除会关闭当前页的 MCP 应用，不影响其他页面。";

  return (
    <section className={ui.group} aria-label="MCP 应用">
      <h2 className={ui.heading}>MCP 应用</h2>
      <div className={ui.cacheRow}>
        <div>
          <strong>应用数据</strong>
          <p>{description}</p>
        </div>
        <button
          type="button"
          ref={actionRef}
          className={ui.clearData}
          disabled={disabled || busy}
          aria-expanded={confirming}
          onClick={toggle}
        >
          清除所有应用数据
        </button>
      </div>
      {confirming ? (
        <div className={ui.cacheActions} role="group" aria-label="确认清除应用数据">
          <p>{effect}</p>
          <button type="button" ref={cancelRef} disabled={busy || disabled} onClick={cancel}>
            取消
          </button>
          <button
            type="button"
            className={ui.dangerAction}
            disabled={busy || disabled}
            aria-busy={busy}
            onClick={confirm}
          >
            {busy ? "正在清除" : "确认清除"}
          </button>
        </div>
      ) : null}
      <p className={ui.cacheStatus} role="status" aria-live="polite">
        {message}
      </p>
    </section>
  );
}
