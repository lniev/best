"use client";

import type { DevService } from "@best/contracts";
import { Button, IconButton } from "@best/ui/button";
import { Play, Server, ShieldCheck, Square, SquareTerminal, X } from "lucide-react";
import { useId, type ComponentProps, type ReactNode, type Ref } from "react";
import { ManagementBadge, ManagementNotice, ManagementRow } from "../management";
import { ToolPanel, ToolTabButton, ToolTabs, ToolToolbar } from "../tool-panel";
import css from "./terminal.module.css";

export type TerminalMode = "terminal" | "services";
export type TerminalPhase = "idle" | "starting" | "running" | "stopping" | "exited";

type FrameProps = Omit<ComponentProps<"section">, "onClose"> & {
  title: string;
  mode: TerminalMode;
  onModeChange(mode: TerminalMode): void;
  phase: TerminalPhase;
  exitCode?: number;
  error?: string;
  authorized?: boolean;
  density?: "compact" | "inherit";
  services: ReactNode;
  onStart(): void;
  onStop(): void;
  onClose?(): void;
};

// A mounted screen can own a live process and scrollback. Switching to the
// service list only hides the screen; process ownership stays with the host.
export function TerminalFrame({
  title, mode, onModeChange, phase, exitCode, error, authorized = true, density = "compact",
  services, onStart, onStop, onClose, children, className, ...props
}: FrameProps) {
  const panelId = useId();
  const shell = mode === "terminal";
  const starting = phase === "starting";
  const stopping = phase === "stopping";
  const exited = phase === "exited";
  const running = phase === "running" || stopping;
  const status = exited
    ? exitCode === undefined ? "已终止" : "退出码 " + exitCode
    : stopping ? "正在终止" : "登录 Shell";
  return (
    <section
      {...props}
      data-terminal-frame=""
      data-density={density === "compact" ? "compact" : undefined}
      className={[css.frame, className].filter(Boolean).join(" ")}
    >
      <ToolToolbar className={css.bar} density="inherit" actions={
        <>
          {shell && authorized && running && (
            <Button type="button" variant="ghost" className={css.run}
              aria-label={stopping ? "正在终止" : "终止"} title="终止当前终端"
              loading={stopping} onClick={onStop}>
              <Square aria-hidden /><span>终止</span>
            </Button>
          )}
          {shell && authorized && exited && (
            <Button type="button" variant="ghost" className={css.run}
              aria-label="重新启动" title="重新启动" onClick={onStart}>
              <Play aria-hidden /><span>重新启动</span>
            </Button>
          )}
          {onClose && (
            <IconButton type="button" title="折叠终端，保留进程" aria-label="折叠终端" onClick={onClose}>
              <X aria-hidden />
            </IconButton>
          )}
        </>
      }>
        <ToolTabs label="终端模式" className={css.tabs}>
          <ToolTabButton id={panelId + "-terminal"} aria-controls={panelId}
            selected={shell} onClick={() => onModeChange("terminal")}>
            <SquareTerminal aria-hidden />终端
          </ToolTabButton>
          <ToolTabButton id={panelId + "-services"} aria-controls={panelId}
            selected={!shell} onClick={() => onModeChange("services")}>
            <Server aria-hidden />服务
          </ToolTabButton>
        </ToolTabs>
        <bdi className={css.title} title={title}>{title}</bdi>
        {shell && authorized && (running || exited) && (
          <span className={css.status} role="status"
            data-phase={exited && exitCode ? "failed" : phase}>
            {status}
          </span>
        )}
      </ToolToolbar>
      {shell && error && <ManagementNotice tone="danger">{error}</ManagementNotice>}
      <ToolPanel className={css.body} label={shell ? "终端" : "服务"}
        aria-labelledby={panelId + "-" + mode} id={panelId}>
        <div className={css.screen} hidden={!shell || !authorized}>{children}</div>
        {!authorized ? (
          <div className={css.empty} role="status">
            <ShieldCheck aria-hidden />
            {shell ? "请先授权项目目录" : "请先授权项目目录后查看服务"}
          </div>
        ) : !shell ? (
          <div className={css.services}>{services}</div>
        ) : (starting || phase === "idle") && (
          <div className={css.empty}>
            <span><SquareTerminal aria-hidden />macOS 登录 Shell，可联网并访问项目外文件</span>
            <Button type="button" variant="outline" onClick={onStart} loading={starting}>
              <Play aria-hidden />{starting ? "正在启动…" : "启动终端"}
            </Button>
          </div>
        )}
      </ToolPanel>
    </section>
  );
}

const states = {
  running: ["运行中", "success"],
  stopped: ["已停止", "neutral"],
  starting: ["启动中", "progress"],
  occupied: ["端口被占用", "warning"],
  failed: ["启动失败", "danger"],
} as const;

export function TerminalServiceRow({ service, actions, children }: {
  service: Pick<DevService, "name" | "port" | "state" | "source" | "cwd" | "command">;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  const [state, tone] = states[service.state];
  const managed = service.source === "managed";
  return (
    <ManagementRow
      className={css.service}
      title={service.name}
      badges={
        <>
          <span className={css.port}>端口 {service.port}</span>
          <ManagementBadge tone={tone} data-state={service.state}>{state}</ManagementBadge>
          <span className={css.source}>{managed ? "已登记" : "外部进程"}</span>
        </>
      }
      description={
        <>
          <bdi className={css.cwd} title={service.cwd}>{service.cwd}</bdi>
          {service.command && (
            <bdi className={css.command} title={service.command}>
              {managed ? "启动命令" : "可执行文件"} · {service.command}
            </bdi>
          )}
        </>
      }
      actions={actions}
    >
      {children}
    </ManagementRow>
  );
}

export function TerminalOutput({ children, label = "终端输出", outputRef }: {
  children: string;
  label?: string;
  outputRef?: Ref<HTMLPreElement>;
}) {
  return (
    <pre className={css.output} role="region" aria-label={label} tabIndex={0} ref={outputRef}>
      {children}
    </pre>
  );
}
