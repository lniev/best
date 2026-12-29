import { Play, Server, ShieldCheck, Square, SquareTerminal, X } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import type { LocalAgentBridge, LocalProject } from "@best/desktop-sdk";
import "@xterm/xterm/css/xterm.css";
import { mountTerminal, type TerminalView } from "./runtime";
import ServicesPanel from "./services";
import styles from "./terminal.module.css";

export type { TerminalView } from "./runtime";

type Props = {
  project: LocalProject;
  active: boolean;
  bridge: LocalAgentBridge;
  onClose?(): void;
  onRunning?(running: boolean): void;
  standalone?: {
    sessionId: string;
    title: string;
    onView(view: TerminalView): void;
  };
};

export function TerminalPanel(props: Props) {
  return (
    <ProjectTerminal
      key={[props.project.id, props.project.authorized, props.standalone?.sessionId].join("/")}
      {...props}
    />
  );
}

function ProjectTerminal({ project, active, bridge, onClose, onRunning, standalone }: Props) {
  const sessionId = standalone?.sessionId;
  const host = useRef<HTMLDivElement>(null);
  const session = useRef<ReturnType<typeof mountTerminal> | undefined>(undefined);
  const [view, setView] = useState<TerminalView>({ phase: "idle" });
  const [showServices, setShowServices] = useState(false);
  const tabId = useId();
  const running = useRef(onRunning);
  const publish = useRef(standalone?.onView);
  useLayoutEffect(() => {
    running.current = onRunning;
    publish.current = standalone?.onView;
  }, [onRunning, standalone?.onView]);
  useLayoutEffect(() => {
    if (!host.current || !project.authorized) return;
    const current = mountTerminal(
      host.current,
      project.id,
      bridge,
      (next) => {
        setView(next);
        // React may batch a fast launch and exit into a single render.
        publish.current?.(next);
      },
      sessionId,
    );
    session.current = current;
    return () => {
      current.dispose();
      session.current = undefined;
    };
  }, [project.id, project.authorized, bridge, sessionId]);
  const showServicesView = showServices && active && project.authorized;
  const terminalVisible = active && !showServices;
  useLayoutEffect(() => {
    session.current?.visible(terminalVisible);
  }, [terminalVisible, project.id, project.authorized, bridge, sessionId]);
  useLayoutEffect(() => {
    running.current?.(!!view.terminalId);
  }, [view.terminalId]);

  const starting = view.phase === "starting";
  const stopped = view.phase === "exited";
  return (
    <section
      hidden={!active}
      aria-label={standalone?.title ?? "项目终端"}
      className={"best-interactive-terminal " + styles.panel}
      data-project-id={project.id}
      data-session-id={sessionId}
      data-terminal-id={view.terminalId}
    >
      <header className={styles.bar}>
        <div
          className={styles.tabs}
          role="tablist"
          aria-label="终端模式"
          onKeyDown={(event) => {
            if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            const next = event.key === "Home" ? false : event.key === "End" ? true : !showServices;
            setShowServices(next);
            event.currentTarget.querySelectorAll("button")[Number(next)]?.focus();
          }}
        >
          <button
            type="button"
            role="tab"
            id={tabId + "-terminal"}
            aria-controls={tabId}
            aria-selected={!showServices}
            tabIndex={showServices ? -1 : 0}
            onClick={() => setShowServices(false)}
          >
            <SquareTerminal size={14} aria-hidden /> 终端
          </button>
          <button
            type="button"
            role="tab"
            id={tabId + "-services"}
            aria-controls={tabId}
            aria-selected={showServices}
            tabIndex={showServices ? 0 : -1}
            onClick={() => setShowServices(true)}
          >
            <Server size={14} aria-hidden /> 服务
          </button>
        </div>
        <bdi title={project.alias ?? project.name}>
          {standalone?.title ?? project.alias ?? project.name}
        </bdi>
        {!showServices && view.terminalId && <span className={styles.state}>登录 Shell</span>}
        {!showServices && stopped && (
          <span role="status">
            {view.exitCode === undefined ? "已终止" : "退出码 " + view.exitCode}
          </span>
        )}
        {!showServices && view.terminalId && (
          <button
            type="button"
            onClick={() => void session.current?.stop()}
            disabled={view.phase === "stopping"}
          >
            <Square size={12} aria-hidden />
            {view.phase === "stopping" ? "正在终止" : "终止"}
          </button>
        )}
        {!showServices && stopped && (
          <button type="button" onClick={() => void session.current?.start()}>
            <Play size={12} aria-hidden />
            重新启动
          </button>
        )}
        {!standalone && (
          <button type="button" title="折叠终端，保留进程" aria-label="折叠终端" onClick={onClose}>
            <X size={15} aria-hidden />
          </button>
        )}
      </header>
      {view.error && !showServices && (
        <div role="alert" className={styles.error}>
          {view.error}
        </div>
      )}
      <div
        className={styles.body}
        role="tabpanel"
        id={tabId}
        aria-labelledby={tabId + (showServices ? "-services" : "-terminal")}
      >
        <div ref={host} className={styles.screen} hidden={showServices} />
        {!stopped && !view.terminalId && !showServices && (
          <div className={styles.empty}>
            <span>
              {project.authorized ? <SquareTerminal size={15} aria-hidden /> : <ShieldCheck size={15} aria-hidden />}
              {project.authorized ? "macOS 登录 Shell，可联网并访问项目外文件" : "请先授权项目目录"}
            </span>
            {project.authorized && (
              <button
                type="button"
                onClick={() => void session.current?.start()}
                disabled={starting}
              >
                <Play size={13} aria-hidden />
                {starting ? "正在启动…" : "启动终端"}
              </button>
            )}
          </div>
        )}
        {showServicesView && (
          <ServicesPanel key={project.id} projectId={project.id} bridge={bridge} />
        )}
        {showServices && !project.authorized && (
          <div className={styles.notice} role="status">
            请先授权项目目录后查看服务
          </div>
        )}
      </div>
    </section>
  );
}
