import { FileText, RefreshCw, RotateCw, Square, X } from "lucide-react";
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

const STATE_LABEL: Record<DevService["state"], string> = {
  running: "运行中",
  stopped: "已停止",
  starting: "启动中",
  occupied: "端口被占用",
  failed: "启动失败",
};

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

  // Call a mutation synchronously from the user's gesture. Even when its
  // result is uncertain, only the read-only list may be requested again.
  const refresh = useCallback(
    async (action?: Mutation) => {
      if (operation.current) return;
      const current = Symbol();
      operation.current = current;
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
      return;
    }
    void refresh(action);
  }

  function toggleLogs(service: DevService) {
    if (logId === service.id) {
      logRequest.current = null;
      setLogId(undefined);
      setLog({ loading: false });
      return;
    }
    setLogId(service.id);
    void loadLogs(service.id);
  }

  const busyAny = pending !== undefined;

  return (
    <section className={styles.services} aria-label="项目服务">
      <div className={styles.toolbar}>
        <span role="status">
          {pending ? ACTIVITY[pending] : "项目服务" + (services ? " · " + services.length : "")}
        </span>
        <button type="button" disabled={busyAny} onClick={() => void refresh()}>
          <RefreshCw size={12} aria-hidden />
          刷新
        </button>
      </div>
      <div className={styles.scroll}>
        {error && (
          <div role="alert" className={styles.error}>
            {error}
          </div>
        )}
        {message && (
          <div role="status" className={styles.notice}>
            {message}
          </div>
        )}
        {services?.length === 0 && (
          <div className={styles.message}>暂无服务。在项目目录中启动开发服务后，点击刷新。</div>
        )}
        {services && services.length > 0 && (
          <ul className={styles.list}>
            {services.map((service) => {
              const managed = service.source === "managed";
              const canRestart =
                managed && service.state !== "occupied" && service.state !== "starting" && !busyAny;
              const formOpen = !managed && expandedId === service.id;
              const logsShown = managed && service.canReadLogs && logId === service.id;
              return (
                <li key={service.id} data-service-port={service.port} className={styles.item}>
                  <div className={styles.row}>
                    <div className={styles.summary}>
                      <bdi className={styles.name}>{service.name}</bdi>
                      <span className={styles.port}>端口 {service.port}</span>
                      <span className={styles.meta} data-state={service.state}>
                        {STATE_LABEL[service.state] ?? service.state}
                      </span>
                      <span className={styles.source}>{managed ? "已登记" : "外部进程"}</span>
                      <bdi className={styles.cwd} title={service.cwd}>
                        {service.cwd}
                      </bdi>
                      {service.command && (
                        <bdi className={styles.command} title={service.command}>
                          {managed ? "启动命令" : "可执行文件"} · {service.command}
                        </bdi>
                      )}
                    </div>
                    <div className={styles.actions}>
                      {!managed && (
                        <button
                          type="button"
                          aria-expanded={formOpen}
                          aria-controls={formOpen ? formId : undefined}
                          disabled={busyAny}
                          onClick={() => toggleRegister(service)}
                        >
                          登记
                        </button>
                      )}
                      {managed && (
                        <>
                          <button
                            type="button"
                            disabled={!canRestart}
                            title={canRestart ? undefined : "端口被占用或启动中时不可重启"}
                            onClick={() =>
                              void refresh({
                                op: "restart",
                                projectId,
                                serviceId: service.id,
                              })
                            }
                          >
                            <RotateCw size={12} aria-hidden />
                            重启
                          </button>
                          <button
                            type="button"
                            disabled={busyAny}
                            aria-expanded={forgetId === service.id}
                            onClick={() =>
                              setForgetId(forgetId === service.id ? undefined : service.id)
                            }
                          >
                            <Square size={12} aria-hidden />
                            取消托管
                          </button>
                        </>
                      )}
                      {managed && service.canReadLogs ? (
                        <button
                          type="button"
                          aria-expanded={logsShown}
                          disabled={busyAny}
                          onClick={() => toggleLogs(service)}
                        >
                          {logsShown ? (
                            <X size={12} aria-hidden />
                          ) : (
                            <FileText size={12} aria-hidden />
                          )}
                          {logsShown ? "关闭日志" : "日志"}
                        </button>
                      ) : (
                        <span className={styles.hint} title="仅可读取由 Best 启动后收集的输出">
                          日志不可用
                        </span>
                      )}
                    </div>
                  </div>
                  {managed && forgetId === service.id && (
                    <div className={styles.confirm} role="group" aria-label="取消托管确认">
                      <p>
                        取消后会移除端口 {service.port} 的登记，并停止由 Best
                        启动的服务。外部进程不受影响。
                      </p>
                      <button
                        type="button"
                        disabled={busyAny}
                        onClick={() =>
                          void refresh({ op: "forget", projectId, serviceId: service.id })
                        }
                      >
                        确认取消托管
                      </button>
                      <button
                        type="button"
                        disabled={busyAny}
                        onClick={() => setForgetId(undefined)}
                      >
                        返回
                      </button>
                    </div>
                  )}
                  {formOpen && (
                    <form
                      id={formId}
                      className={styles.form}
                      onSubmit={(event) => {
                        event.preventDefault();
                        submitRegister(service);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Escape") {
                          event.preventDefault();
                          toggleRegister(service);
                        }
                      }}
                    >
                      <div className={styles.field}>
                        <span>工作目录</span>
                        <output>{service.cwd}</output>
                      </div>
                      <div className={styles.field}>
                        <span>端口</span>
                        <output>{service.port}</output>
                      </div>
                      <label className={styles.field}>
                        <span>启动命令</span>
                        <input
                          aria-label="启动命令"
                          autoFocus
                          className={styles["command-input"]}
                          type="text"
                          value={command}
                          onPaste={(event) => {
                            if (
                              /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(
                                event.clipboardData.getData("text/plain"),
                              )
                            ) {
                              event.preventDefault();
                              setFormError("粘贴已拦截，请使用不含控制字符的单行命令。");
                            }
                          }}
                          onChange={(event) => {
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
                      <div className={styles.notice}>
                        请填写实际启动命令，勿含密钥。登记不会中断当前服务。授权后，本项目的 Agent
                        可直接停止服务，并用你当前的账号在登记目录运行这条命令。
                      </div>
                      {formError && <div role="alert">{formError}</div>}
                      <div className={styles["form-actions"]}>
                        <button type="submit" disabled={busyAny || !command.trim() || !!formError}>
                          确认登记
                        </button>
                        <button
                          type="button"
                          disabled={busyAny}
                          onClick={() => toggleRegister(service)}
                        >
                          取消
                        </button>
                      </div>
                    </form>
                  )}
                  {logsShown && (
                    <div className={styles.logs} ref={logPanel}>
                      <div className={styles["logs-bar"]}>
                        <span>{service.name} 的日志</span>
                        <button
                          type="button"
                          disabled={busyAny || log.loading}
                          onClick={() => void loadLogs(service.id)}
                        >
                          <RefreshCw size={12} aria-hidden />
                          刷新日志
                        </button>
                        <button type="button" onClick={() => toggleLogs(service)}>
                          <X size={12} aria-hidden />
                          关闭
                        </button>
                      </div>
                      {log.error && (
                        <div role="alert" className={styles["log-error"]}>
                          {log.error}
                        </div>
                      )}
                      <pre ref={logOutput} role="region" aria-label="服务日志" tabIndex={0}>
                        {log.loading
                          ? "正在读取日志…"
                          : log.output || (log.error ? "" : "暂无日志输出。")}
                      </pre>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
