import { Ellipsis, FileText, RefreshCw, RotateCw, Unlink, X } from "lucide-react";
import { Button, IconButton } from "@best/ui/button";
import { Input } from "@best/ui/input";
import { Menu } from "@best/ui/menu";
import { Dialog } from "@best/ui/dialog";
import { ManagementNotice } from "@best/workspace/management";
import { PanelFacts } from "@best/workspace/tool-panel";
import { TerminalOutput, TerminalServiceRow } from "@best/workspace/tools/terminal";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  devServiceRequestSchema,
  type DevService,
  type DevServiceRequest,
  type DevServiceResult,
} from "@best/contracts";
import type { LocalAgentBridge } from "@best/desktop-sdk";
import styles from "./services.module.css";

type Props = {
  projectId: string;
  bridge: Pick<LocalAgentBridge, "services">;
};

type Mutation = Extract<DevServiceRequest, { op: "register" | "restart" | "forget" }>;

const ACTIVITY = {
  list: "正在查找服务…",
  register: "正在确认登记…",
  restart: "正在重启服务…",
  forget: "正在取消托管…",
};

function messageOf(cause: unknown) {
  const text = cause instanceof Error ? cause.message.replace(/^Error: /, "") : "";
  return /^\p{Script=Han}[^\\/\p{Cc}\p{Cf}]{1,180}$/u.test(text)
    ? text
    : "操作失败，请核对项目授权和服务状态。";
}

function listOf(result: DevServiceResult | undefined): DevService[] | undefined {
  return result && Array.isArray(result.services) ? result.services : undefined;
}

type LogState = { output?: string; error?: string; loading: boolean };

/** Rendered under a per-project/per-mount key so lifecycle state resets cleanly. */
export default function ServicesPanel({ projectId, bridge }: Props) {
  const operation = useRef<symbol | null>(null);
  const logRequest = useRef<symbol | null>(null);
  const logPanel = useRef<HTMLDivElement>(null);
  const logOutput = useRef<HTMLPreElement>(null);
  const [services, setServices] = useState<DevService[] | null>(null);
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState<keyof typeof ACTIVITY | undefined>("list");
  const [expandedId, setExpandedId] = useState<string>();
  const [forgetId, setForgetId] = useState<string>();
  const [command, setCommand] = useState("");
  const [formError, setFormError] = useState<string>();
  const [message, setMessage] = useState<string>();
  const [logId, setLogId] = useState<string>();
  const [log, setLog] = useState<LogState>({ loading: false });
  const formId = useId();
  const commandInput = useRef<HTMLInputElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const dialogTrigger = useRef<HTMLButtonElement | null>(null);
  const restore = useRef<HTMLButtonElement | null>(null);
  const logsButton = useRef<HTMLButtonElement | null>(null);
  const logRegion = useId();

  // Call a mutation synchronously from the user's gesture. Even when its
  // result is uncertain, only the read-only list may be requested again.
  const refresh = useCallback(
    async (action?: Mutation) => {
      if (operation.current) return;
      const current = Symbol();
      operation.current = current;
      if (document.activeElement instanceof HTMLButtonElement &&
          refreshButton.current?.closest("section")?.contains(document.activeElement))
        restore.current = document.activeElement;
      setPending(action?.op ?? "list");
      setError(undefined);
      setMessage(undefined);
      setForgetId(undefined);
      logRequest.current = null;
      setLogId(undefined);
      setLog({ loading: false });
      let issue: string | undefined;
      let result: DevServiceResult | undefined;
      if (action) {
        try {
          result = await bridge.services(action);
        } catch (cause) {
          issue = messageOf(cause);
        }
        if (current !== operation.current) return;
        if (!issue) {
          setExpandedId(undefined);
          setCommand("");
          setFormError(undefined);
        }
      }
      try {
        const reply = await bridge.services({ op: "list", projectId });
        if (current !== operation.current) return;
        const list = listOf(reply);
        if (!list) throw new Error("未获取到服务列表，请刷新。");
        setServices(list);
        if (issue) {
          setError(issue);
        } else if (action) {
          // Confirm against the new inventory. Forget returns no service row.
          const updated = result?.service;
          const confirmed =
            action.op === "forget"
              ? result &&
                !list.some((item) => item.source === "managed" && item.id === action.serviceId)
              : updated &&
                updated.source === "managed" &&
                (action.op === "register"
                  ? updated.command === action.command
                  : updated.id === action.serviceId) &&
                list.some(
                  (item) =>
                    item.id === updated.id &&
                    item.source === "managed" &&
                    (action.op !== "restart" || item.state === "running"),
                );
          if (!confirmed) setError("操作结果待核对，请刷新服务列表。");
          else
            setMessage(
              action.op === "restart"
                ? "服务已重启"
                : action.op === "register"
                  ? "已登记，未重启服务。"
                  : "已取消托管",
            );
        }
      } catch (cause) {
        if (current === operation.current) {
          setServices(null);
          setError(issue ?? (action ? "操作后未能核对服务状态，请刷新列表。" : messageOf(cause)));
        }
      } finally {
        if (current === operation.current) {
          operation.current = null;
          setPending(undefined);
        }
      }
    },
    [projectId, bridge],
  );

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (active) void refresh();
    });
    return () => {
      active = false;
      operation.current = null;
      logRequest.current = null;
    };
  }, [refresh]);

  useLayoutEffect(() => {
    if (!logId || log.loading) return;
    const output = logOutput.current;
    if (output) output.scrollTop = output.scrollHeight;
    logPanel.current?.scrollIntoView({ block: "start" });
  }, [logId, log.loading]);

  async function loadLogs(serviceId: string) {
    const ticket = Symbol();
    logRequest.current = ticket;
    setLog({ loading: true });
    try {
      const result = await bridge.services({ op: "logs", projectId, serviceId });
      if (ticket !== logRequest.current) return;
      setLog(
        typeof result?.output === "string"
          ? { output: result.output, loading: false }
          : { error: "未获取到日志内容", loading: false },
      );
    } catch (cause) {
      if (ticket !== logRequest.current) return;
      setLog({ error: messageOf(cause), loading: false });
    }
  }

  function toggleRegister(service: DevService) {
    setForgetId(undefined);
    setExpandedId((current) => (current === service.id ? undefined : service.id));
    setCommand("");
    setFormError(undefined);
  }

  function submitRegister(service: DevService) {
    const action = { op: "register", projectId, serviceId: service.id, command } as const;
    if (
      !devServiceRequestSchema.safeParse(action).success ||
      /[\p{Cf}\u2028\u2029]/u.test(command)
    ) {
      setFormError("请输入不超过 4096 个字符的单行启动命令，不含控制字符。");
      commandInput.current?.focus();
      return;
    }
    void refresh(action);
  }

  function toggleLogs(service: DevService) {
    if (logId === service.id) {
      logRequest.current = null;
      setLogId(undefined);
      setLog({ loading: false });
      logsButton.current?.focus({ preventScroll: true });
      return;
    }
    setLogId(service.id);
    void loadLogs(service.id);
  }

  const busyAny = pending !== undefined;

  const registering = services?.find(s => s.source === "external" && s.id === expandedId);
  const forgetting = services?.find(s => s.source === "managed" && s.id === forgetId);

  // Refresh can replace a row or temporarily disable its trigger. Only restore
  // focus when it has not moved elsewhere during the roundtrip.
  useLayoutEffect(() => {
    if (busyAny || !restore.current) return;
    const previous = restore.current;
    restore.current = null;
    if (registering) {
      commandInput.current?.focus();
    } else if (document.activeElement === document.body) {
      const target = previous.isConnected && !previous.disabled ? previous : refreshButton.current;
      target?.focus({ preventScroll: true });
    }
  }, [busyAny, registering]);

  return (
    <section className={styles.services} aria-label="项目服务">
      <div className={styles.toolbar}>
        <span role="status">
          {pending ? ACTIVITY[pending] : "项目服务" + (services ? " · " + services.length : "")}
        </span>
        <Button
          type="button"
          ref={refreshButton}
          variant="ghost"
          disabled={busyAny}
          loading={pending === "list"}
          onClick={() => void refresh()}
        >
          <RefreshCw aria-hidden />刷新
        </Button>
      </div>
      <div className={styles.scroll}>
        {error && !registering && <ManagementNotice tone="danger">{error}</ManagementNotice>}
        {message && <ManagementNotice tone="success">{message}</ManagementNotice>}
        {services?.length === 0 && (
          <ManagementNotice>暂无服务。在项目目录中启动开发服务后，点击刷新。</ManagementNotice>
        )}
        {services && services.length > 0 && (
          <ul className={styles.list}>
            {services.map(service => {
              const managed = service.source === "managed";
              const canRestart = service.state !== "occupied" && service.state !== "starting";
              const logsShown = managed && service.canReadLogs && logId === service.id;
              return (
                <li key={service.id} data-service-port={service.port}>
                  <TerminalServiceRow service={service} actions={
                    <>
                      {!managed ? (
                        <Button
                          type="button"
                          variant="outline"
                          aria-haspopup="dialog"
                          disabled={busyAny}
                          onClick={event => {
                            dialogTrigger.current = event.currentTarget;
                            setError(undefined);
                            toggleRegister(service);
                          }}
                        >
                          登记
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          variant="outline"
                          disabled={!canRestart || busyAny}
                          title={canRestart ? undefined : "端口被占用或启动中时不可重启"}
                          onClick={() => void refresh({ op: "restart", projectId, serviceId: service.id })}
                        >
                          <RotateCw aria-hidden />重启
                        </Button>
                      )}
                      {managed && service.canReadLogs ? (
                        <Button
                          type="button"
                          variant="ghost"
                          aria-expanded={logsShown}
                          aria-controls={logsShown ? logRegion : undefined}
                          disabled={busyAny}
                          onClick={event => {
                            logsButton.current = event.currentTarget;
                            toggleLogs(service);
                          }}
                        >
                          {logsShown ? <X aria-hidden /> : <FileText aria-hidden />}
                          {logsShown ? "关闭日志" : "日志"}
                        </Button>
                      ) : (
                        <span className={styles.hint} title="仅可读取由 Everon 启动后收集的输出">
                          日志不可用
                        </span>
                      )}
                      {managed && (
                        <Menu.Root onOpenChange={(open, details) => {
                          if (open && details.trigger instanceof HTMLButtonElement)
                            dialogTrigger.current = details.trigger;
                        }}>
                          <Menu.Trigger
                            render={<IconButton type="button" aria-label={"管理服务 " + service.name} />}
                            disabled={busyAny}
                            title="更多操作"
                          >
                            <Ellipsis aria-hidden />
                          </Menu.Trigger>
                          <Menu.Content aria-label="服务操作" positioner={{ align: "end" }}
                            finalFocus={() => !document.querySelector("dialog[open]")}>
                            <Menu.Item tone="danger" onClick={() => setForgetId(service.id)}>
                              <Unlink aria-hidden />取消托管
                            </Menu.Item>
                          </Menu.Content>
                        </Menu.Root>
                      )}
                    </>
                  }>
                    {logsShown && (
                      <div className={styles.logs} ref={logPanel} id={logRegion} onKeyDown={event => {
                        if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing)
                          return;
                        event.preventDefault();
                        event.stopPropagation();
                        toggleLogs(service);
                      }}>
                        <div className={styles.toolbar}>
                          <span>{service.name} 的日志</span>
                          <Button
                            type="button"
                            variant="ghost"
                            disabled={busyAny || log.loading}
                            loading={log.loading}
                            onClick={() => void loadLogs(service.id)}
                          >
                            <RefreshCw aria-hidden />刷新日志
                          </Button>
                          <IconButton type="button" aria-label="关闭" title="关闭日志" onClick={() => toggleLogs(service)}>
                            <X aria-hidden />
                          </IconButton>
                        </div>
                        {log.error && <ManagementNotice tone="danger">{log.error}</ManagementNotice>}
                        <TerminalOutput outputRef={logOutput} label="服务日志">
                          {log.loading ? "正在读取日志…" : log.output || (log.error ? "" : "暂无日志输出。")}
                        </TerminalOutput>
                      </div>
                    )}
                  </TerminalServiceRow>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {forgetting && (
        <Dialog
          title="取消托管？"
          size="sm"
          busy={busyAny}
          initialFocus={cancel}
          returnFocus={dialogTrigger}
          showClose={false}
          onClose={() => setForgetId(undefined)}
          description={
            <>取消后会移除「<bdi>{forgetting.name}</bdi>」的端口 {forgetting.port} 登记，并停止由 Everon 启动的服务。外部进程不受影响。</>
          }
          footer={
            <>
              <Button ref={cancel} type="button" variant="outline" onClick={() => setForgetId(undefined)}>返回</Button>
              <Button type="button" variant="destructive" disabled={busyAny}
                onClick={() => void refresh({ op: "forget", projectId, serviceId: forgetting.id })}>
                确认取消托管
              </Button>
            </>
          }
        />
      )}
      {registering && (
        <Dialog
          title="登记项目服务"
          initialFocus={commandInput}
          returnFocus={dialogTrigger}
          busy={busyAny}
          onClose={() => toggleRegister(registering)}
          footer={
            <>
              <Button type="button" variant="outline" disabled={busyAny}
                onClick={() => toggleRegister(registering)}>取消</Button>
              <Button type="submit" form={formId} loading={busyAny}
                disabled={!command.trim() || !!formError}>确认登记</Button>
            </>
          }
        >
          <form id={formId} className={styles.form} onSubmit={event => {
            event.preventDefault();
            submitRegister(registering);
          }}>
            <PanelFacts>
              <dt>服务</dt><dd><bdi>{registering.name}</bdi></dd>
              <dt>工作目录</dt><dd><bdi>{registering.cwd}</bdi></dd>
              <dt>端口</dt><dd>{registering.port}</dd>
            </PanelFacts>
            <label className={styles.field}>
              启动命令
              <Input
                ref={commandInput}
                type="text"
                value={command}
                aria-invalid={!!formError}
                aria-describedby={formError ? formId + "-error" : formId + "-hint"}
                onPaste={event => {
                  if (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(event.clipboardData.getData("text/plain"))) {
                    event.preventDefault();
                    setFormError("粘贴已拦截，请使用不含控制字符的单行命令。");
                  }
                }}
                onChange={event => {
                  setCommand(event.target.value);
                  setFormError(undefined);
                }}
                placeholder="输入实际启动命令"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                disabled={busyAny}
              />
            </label>
            <p id={formId + "-hint"} className={styles.hint}>
              请填写实际启动命令，勿含密钥。登记不会中断当前服务。授权后，本项目的 Agent
              可直接停止服务，并用你当前的账号在登记目录运行这条命令。
            </p>
            {formError && <ManagementNotice tone="danger" id={formId + "-error"}>{formError}</ManagementNotice>}
            {error && <ManagementNotice tone="danger">{error}</ManagementNotice>}
          </form>
        </Dialog>
      )}
    </section>
  );
}
