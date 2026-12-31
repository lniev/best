"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { Database } from "lucide-react";
import { Button } from "@best/ui/button";
import { Dialog } from "@best/ui/dialog";
import { ManagementNotice, ManagementRow } from "../management";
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
  const [phase, setPhase] = useState<"idle" | "confirm" | "clearing" | "done" | "failed">("idle");
  const action = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const pending = useRef(false);
  const busy = phase === "clearing";
  const confirming = phase === "confirm" || busy || phase === "failed";

  useLayoutEffect(() => {
    // Dialog cleanup can run before React re-enables the original button.
    if (phase === "done" && document.activeElement === document.body)
      action.current?.focus({ preventScroll: true });
  }, [phase]);

  async function confirm() {
    if (pending.current || disabled) return;
    pending.current = true;
    setPhase("clearing");
    try {
      setPhase((await clear()) ? "done" : "failed");
    } catch {
      setPhase("failed");
    } finally {
      pending.current = false;
    }
  }

  const description = desktop
    ? "当前账号的 MCP 应用站点数据和临时工具缓存" +
      (count ? `（含 ${count} 个隔离页面）` : "")
    : "当前页的 MCP 应用数据和工具详情";
  const effect = desktop
    ? "清除会关闭当前账号的 MCP 应用和临时连接，保留启用和授权，后续按需重连。"
    : "清除会关闭当前页的 MCP 应用，不影响其他页面。";

  return (
    <section className={ui.group} aria-label="MCP 应用">
      <div className={ui.heading}><h2>MCP 应用</h2></div>
      <ManagementRow
        title="应用数据"
        icon={<Database aria-hidden />}
        description={description}
        actions={
          <Button
            type="button"
            ref={action}
            variant="outline"
            disabled={disabled || busy}
            aria-haspopup="dialog"
            onClick={() => setPhase("confirm")}
          >
            清除所有应用数据
          </Button>
        }
      />
      {phase === "done" && <ManagementNotice tone="success">已清除应用数据</ManagementNotice>}
      {confirming && (
        <Dialog
          title="确认清除应用数据？"
          description={effect}
          initialFocus={cancel}
          returnFocus={action}
          busy={busy}
          size="sm"
          showClose={false}
          onClose={() => setPhase("idle")}
          footer={
            <>
              <Button type="button" ref={cancel} variant="outline" disabled={busy} onClick={() => setPhase("idle")}>
                取消
              </Button>
              <Button type="button" variant="destructive" disabled={disabled} loading={busy} onClick={confirm}>
                {busy ? "正在清除" : "确认清除"}
              </Button>
            </>
          }
        >
          {phase === "failed" && <ManagementNotice tone="danger">清除失败，请核对状态后重试。</ManagementNotice>}
        </Dialog>
      )}
    </section>
  );
}
