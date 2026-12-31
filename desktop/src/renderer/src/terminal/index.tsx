import { TerminalFrame, type TerminalMode } from "@best/workspace/tools/terminal";
import { useLayoutEffect, useRef, useState } from "react";
import type { LocalAgentBridge, LocalProject } from "@best/desktop-sdk";
import type { TerminalOwner } from "@best/contracts";
import "@xterm/xterm/css/xterm.css";
import { mountTerminal, type TerminalView } from "./runtime";
import ServicesPanel from "./services";
import styles from "./terminal.module.css";

export type { TerminalView } from "./runtime";

type Props = {
  project: LocalProject;
  active: boolean;
  bridge: LocalAgentBridge;
  owner?: TerminalOwner;
  onClose?(): void;
  onRunning?(running: boolean): void;
  standalone?: {
    sessionId: string;
    title: string;
    owner?: TerminalOwner;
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

function ProjectTerminal({ project, active, bridge, owner, onClose, onRunning, standalone }: Props) {
  const sessionId = standalone?.sessionId;
  const terminalOwner = standalone?.owner ?? owner;
  const title = standalone?.title ?? project.alias ?? project.name;
  const host = useRef<HTMLDivElement>(null);
  const session = useRef<ReturnType<typeof mountTerminal> | undefined>(undefined);
  const startOptions = useRef({ owner: terminalOwner, title });
  const [view, setView] = useState<TerminalView>({ phase: "idle" });
  const [mode, setMode] = useState<TerminalMode>("terminal");
  const running = useRef(onRunning);
  const publish = useRef(standalone?.onView);
  useLayoutEffect(() => {
    running.current = onRunning;
    publish.current = standalone?.onView;
    startOptions.current = { owner: terminalOwner, title };
    session.current?.configure(startOptions.current);
  }, [onRunning, standalone?.onView, terminalOwner, title]);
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
      startOptions.current,
    );
    session.current = current;
    return () => {
      current.dispose();
      session.current = undefined;
    };
  }, [project.id, project.authorized, bridge, sessionId]);
  const terminalVisible = active && mode === "terminal";
  useLayoutEffect(() => {
    session.current?.visible(terminalVisible);
  }, [terminalVisible, project.id, project.authorized, bridge, sessionId]);
  useLayoutEffect(() => {
    running.current?.(!!view.terminalId);
  }, [view.terminalId]);

  return (
    <TerminalFrame
      hidden={!active}
      title={title}
      aria-label={standalone?.title ?? "项目终端"}
      className="best-interactive-terminal"
      data-project-id={project.id}
      data-session-id={sessionId}
      data-terminal-id={view.terminalId}
      authorized={project.authorized}
      mode={mode}
      onModeChange={setMode}
      phase={view.phase}
      exitCode={view.exitCode}
      error={view.error}
      onStart={() => void session.current?.start()}
      onStop={() => void session.current?.stop()}
      onClose={standalone ? undefined : onClose}
      services={active && <ServicesPanel projectId={project.id} bridge={bridge} />}
    >
      <div ref={host} className={styles.screen} />
    </TerminalFrame>
  );
}
