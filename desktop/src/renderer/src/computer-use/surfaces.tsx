import { useState, type ReactNode } from "react";
import {
  Clock,
  Hand,
  Maximize2,
  Minimize2,
  Monitor,
  RefreshCw,
} from "lucide-react";
import type { ComputerUseState } from "@best/desktop-sdk";
import { useComputerUse } from "./context";
import styles from "./surfaces.module.css";

export { ComputerSettings } from "./settings";
export { ComputerApproval } from "./approval";

type Phase = ComputerUseState["phase"];
const phases: Record<Phase, string> = {
  idle: "空闲",
  starting: "准备中",
  ready: "就绪",
  running: "正在操作",
  waiting: "等待授权",
  stopped: "已停止",
  error: "异常",
};
const statuses: Record<string, string> = {
  running: "进行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
};
const previewPattern = /^data:image\/(?:png|jpeg|webp);base64,[a-z0-9+/=\s]+$/i;
const clock = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

function isPreview(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 8 * 1024 * 1024 &&
    previewPattern.test(value)
  );
}

const cloudPhases: Record<
  NonNullable<ComputerUseState["cloud"]>["phase"],
  string
> = {
  off: "未开启",
  connecting: "连接中",
  online: "已连接",
  error: "连接失败",
};

function cloudConnected(state?: ComputerUseState) {
  const phase = state?.cloud?.phase;
  return phase === "online" || phase === "connecting";
}

function cloudCurrentTaskId(state?: ComputerUseState): string | undefined {
  if (!state) return undefined;
  if (state.agentName !== "Best Cloud") return undefined;
  if (state.phase !== "running" && state.phase !== "waiting") return undefined;
  if (!cloudConnected(state)) return undefined;
  return state.taskId || undefined;
}

export function ComputerButton({
  open,
  selected,
  side,
  cloudOnly,
}: {
  open: () => void;
  selected?: boolean;
  side?: boolean;
  cloudOnly?: boolean;
}) {
  const { state, supported, run } = useComputerUse();
  const taskId = state?.taskId;
  const stopId = cloudOnly
    ? cloudCurrentTaskId(state)
    : (cloudCurrentTaskId(state) ?? (state?.enabled ? taskId : undefined));

  if (!supported || !stopId) return null;

  return (
    <span className={styles.toolbar}>
      <button
        type="button"
        className={styles.tool}
        aria-label={side ? "侧边聊天电脑操作" : "电脑操作"}
        title={side ? "侧边聊天电脑操作" : "电脑操作"}
        aria-pressed={!!selected}
        data-selected={selected ? "true" : undefined}
        data-active="true"
        onClick={open}
      >
        <Monitor size={15} aria-hidden="true" />
        <i className={styles.dot} aria-hidden="true" />
      </button>
      <button
        type="button"
        className={styles.takeover}
        aria-label="停止并接管"
        title="停止并接管"
        onClick={() => run({ op: "stop", taskId: stopId })}
      >
        <Hand size={13} aria-hidden="true" />
      </button>
    </span>
  );
}

export function ComputerPane({
  onOpenSettings,
}: {
  onOpenSettings?: () => void;
}) {
  const { state, supported, pending, issue, run } = useComputerUse();
  const [zoom, setZoom] = useState(false);
  const canRefresh = supported && !pending;
  const refresh = () => run({ op: "refresh" });
  const preview = state?.preview;
  const src = isPreview(preview?.dataUrl) ? preview.dataUrl : undefined;

  const notInstalled = !!state && !state.installed;
  const missingPermissions =
    !!state &&
    state.installed &&
    (!state.accessibility || !state.screenRecording);
  const disabled = !!state && !state.enabled;
  const cloudError = state?.cloud?.phase === "error";
  const abnormal = !!state && (state.phase === "error" || !!state.error);
  const needsSettings =
    !supported || notInstalled || missingPermissions || disabled;
  const settingsButton = (label = "前往设置") =>
    onOpenSettings ? (
      <button type="button" onClick={onOpenSettings}>
        {label}
      </button>
    ) : (
      <span className={styles.hint}>
        请在侧栏的“设置 → 电脑操作”中调整。
      </span>
    );
  const showSettingsAction = !needsSettings;

  let statusLabel: string;
  let statusTone: "off" | "ok" | "busy" | "error";
  if (!supported) {
    statusLabel = "未启用";
    statusTone = "off";
  } else if (!state) {
    statusLabel = issue ? phases.error : "加载中";
    statusTone = issue ? "error" : "off";
  } else if (issue || abnormal || !state.installed) {
    statusLabel = phases.error;
    statusTone = "error";
  } else if (!state.enabled) {
    statusLabel = "未启用";
    statusTone = "off";
  } else if (missingPermissions) {
    statusLabel = "缺少权限";
    statusTone = "error";
  } else if (
    state.locked ||
    state.phase === "idle"
  ) {
    statusLabel = state.locked ? "屏幕已锁定" : phases[state.phase];
    statusTone = "off";
  } else {
    statusLabel = phases[state.phase];
    statusTone =
      state.phase === "ready"
        ? "ok"
        : state.phase === "stopped"
          ? "off"
          : "busy";
  }

  const taskId = state?.taskId;
  const stopId =
    cloudCurrentTaskId(state) ?? (state?.enabled ? taskId : undefined);
  const canStop = !!stopId;
  const canClear = canRefresh && !taskId;
  const hasPreview = !!src;
  const history = state?.history ?? [];
  const allowedApps = state?.allowedApps ?? [];
  const hasHistory = history.length > 0;
  const hasApps = allowedApps.length > 0;
  const readyIdle =
    !!state &&
    state.enabled &&
    state.installed &&
    !!state.accessibility &&
    !!state.screenRecording &&
    !state.locked &&
    state.phase === "idle" &&
    !taskId &&
    !abnormal &&
    !issue &&
    !hasApps &&
    !hasPreview &&
    !hasHistory;

  const cloud = state?.cloud;
  const cloudPhase = cloud?.phase ?? "off";
  const cloudOn = !!state && cloudPhase !== "off";

  const notices: ReactNode[] = [];
  if (!supported) {
    notices.push(
      <div className={styles.notice} role="status" key="unsupported">
        <p>当前环境不支持电脑操作。</p>
        {settingsButton()}
      </div>,
    );
  } else if (state) {
    const { installed, enabled, accessibility, screenRecording, locked } =
      state;
    const missing = [
      !accessibility && "辅助功能",
      !screenRecording && "屏幕录制",
    ].filter(Boolean);
    const settingText = !installed
      ? "电脑操作执行器未安装，请前往设置检查。"
      : missing.length > 0
        ? `需要系统权限：${missing.join("、")}。请在设置中授权。`
        : !enabled
          ? "电脑操作未启用。"
          : undefined;
    if (settingText) {
      notices.push(
        <div className={styles.notice} role="status" key="setting">
          <p>{settingText}</p>
          {settingsButton()}
        </div>,
      );
    }
    if (installed && locked) {
      notices.push(
        <p className={styles.note} key="locked">
          屏幕已锁定，请先解锁电脑。
        </p>,
      );
    }
  }

  return (
    <section className={styles.page} aria-label="电脑操作">
      <header className={styles.head}>
        <div className={styles.status}>
          <span
            className={styles.statusDot}
            data-tone={statusTone}
            aria-hidden="true"
          />
          <span className={styles.phase}>{statusLabel}</span>
          {state?.agentName && (
            <span className={styles.metaText} title={state.agentName}>
              {state.agentName}
            </span>
          )}
          {state?.action && (
            <span className={styles.action} title={state.action}>
              {state.action}
            </span>
          )}
        </div>
        <div className={styles.headActions}>
          {canStop && (
            <button
              type="button"
              className={styles.takeover}
              aria-label="停止并接管"
              title="停止并接管"
              onClick={() => stopId && run({ op: "stop", taskId: stopId })}
            >
              <Hand size={13} aria-hidden="true" />
              停止并接管
            </button>
          )}
          <button
            type="button"
            className={styles.icon}
            aria-label="刷新电脑操作状态"
            title="刷新"
            disabled={!canRefresh}
            onClick={refresh}
          >
            <RefreshCw size={15} aria-hidden="true" />
          </button>
        </div>
      </header>

      {canStop && (
        <p className={styles.note}>
          接管仅停止本轮操作，已记住的授权仍然有效。
        </p>
      )}

      {cloudOn && (
        <div
          className={styles.cloud}
          role="status"
          data-error={cloudPhase === "error" ? "true" : undefined}
        >
          <span>
            Best Cloud · {cloudPhases[cloudPhase]}
            {cloud?.name ? ` · ${cloud.name}` : ""}
          </span>
          {cloudPhase === "error" && cloud?.error ? (
            <span className={styles.error}>{cloud.error}</span>
          ) : null}
        </div>
      )}
      {cloudError && showSettingsAction && (
        <div className={styles.inlineAction}>{settingsButton()}</div>
      )}

      {issue && <p className={styles.note}>{issue}</p>}
      {state?.error && <p className={styles.error}>{state.error}</p>}
      {!state && supported && !issue && (
        <p className={styles.note}>正在读取电脑操作状态…</p>
      )}

      {notices.length > 0 && <div className={styles.notices}>{notices}</div>}

      {!state ? null : readyIdle ? (
        <div className={styles.empty}>
          <Monitor size={30} aria-hidden="true" />
          <p className={styles.emptyTitle}>等待电脑操作</p>
          <p className={styles.emptyText}>
            Agent 操作电脑时，最近的截图和操作记录会显示在这里。
          </p>
        </div>
      ) : (
        <>
          {hasPreview && (
            <figure className={styles.preview}>
              <button
                type="button"
                className={styles.shot}
                data-zoom={zoom ? "true" : "false"}
                tabIndex={0}
                aria-label={zoom ? "返回原比例" : "放大截图"}
                title={zoom ? "返回原比例" : "放大截图"}
                onClick={() => setZoom((value) => !value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && zoom) setZoom(false);
                  if (
                    event.key === "ArrowLeft" ||
                    event.key === "ArrowRight" ||
                    event.key === "ArrowUp" ||
                    event.key === "ArrowDown"
                  ) {
                    if (!zoom) return;
                    event.preventDefault();
                    const el = event.currentTarget;
                    const x =
                      event.key === "ArrowLeft"
                        ? -32
                        : event.key === "ArrowRight"
                          ? 32
                          : 0;
                    const y =
                      event.key === "ArrowUp"
                        ? -32
                        : event.key === "ArrowDown"
                          ? 32
                          : 0;
                    el.scrollLeft += x;
                    el.scrollTop += y;
                  }
                }}
              >
                <img
                  src={src}
                  alt="最近一次观察截图"
                  data-zoom={zoom ? "true" : "false"}
                />
                <span className={styles.shotIcon} aria-hidden="true">
                  {zoom ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
                </span>
              </button>
              {!!preview?.at && (
                <figcaption className={styles.caption}>
                  <Clock size={12} aria-hidden="true" />
                  最近截图 {clock.format(preview.at)}
                  {zoom ? " · 原图比例" : ""}
                </figcaption>
              )}
            </figure>
          )}

          {hasApps && (
            <div className={styles.group}>
              <h3>允许的应用</h3>
              <ul className={styles.apps}>
                {allowedApps.map((app, index) => (
                  <li key={`${app}-${index}`}>{app}</li>
                ))}
              </ul>
            </div>
          )}

          {hasHistory && (
            <div className={styles.group}>
              <div className={styles.groupHead}>
                <h3>最近操作</h3>
                {canClear && (
                  <button
                    type="button"
                    disabled={!canClear}
                    onClick={() => run({ op: "clear" })}
                  >
                    清除记录
                  </button>
                )}
              </div>
              <ol className={styles.history}>
                {history.map((entry, index) => (
                  <li key={`${entry.at}-${index}`}>
                    <bdi className={styles.metaText} title={entry.label}>
                      {entry.label}
                    </bdi>
                    <span className={styles.label}>
                      {clock.format(entry.at)}
                    </span>
                    <span className={styles.badge}>
                      {statuses[entry.status] ?? entry.status}
                    </span>
                  </li>
                ))}
              </ol>
            </div>
          )}

          {canClear && hasPreview && !hasHistory && (
            <div className={styles.foot}>
              <button
                type="button"
                disabled={!canClear}
                onClick={() => run({ op: "clear" })}
              >
                清除记录
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
