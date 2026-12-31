import { useState } from "react";
import { Button, IconButton } from "@best/ui/button";
import { ToolToolbar } from "@best/workspace/tool-panel";
import { ManagementBadge } from "@best/workspace/management";
import { FeedbackState } from "@best/workspace/feedback";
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
  if (state.agentName !== "Everon Cloud") return undefined;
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
    <span className={styles.toolbar} data-density="compact">
      <IconButton
        type="button"
        className={styles.tool}
        aria-label={side ? "侧边聊天电脑操作" : "电脑操作"}
        title={side ? "侧边聊天电脑操作" : "电脑操作"}
        aria-pressed={!!selected}
        onClick={open}
      >
        <Monitor size={15} aria-hidden="true" />
        <i className={styles.dot} aria-hidden="true" />
      </IconButton>
      <IconButton
        type="button"
        className={styles.takeover}
        aria-label="停止并接管"
        title="停止并接管"
        onClick={() => run({ op: "stop", taskId: stopId })}
      >
        <Hand size={13} aria-hidden="true" />
      </IconButton>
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

  const missingPermissions =
    !!state &&
    state.installed &&
    (!state.accessibility || !state.screenRecording);
  const cloudError = state?.cloud?.phase === "error";
  const abnormal = !!state && (state.phase === "error" || !!state.error);
  const settingsAction = onOpenSettings ? (
    <Button type="button" variant="outline" onClick={onOpenSettings}>前往设置</Button>
  ) : (
    <span className={styles.hint}>请在「设置 → 电脑操作」中调整。</span>
  );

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

  const missing = [
    !state?.accessibility && "辅助功能",
    !state?.screenRecording && "屏幕录制",
  ].filter(Boolean);
  const settingText = !supported ? "当前环境不支持电脑操作。" :
    !state ? undefined :
    !state.installed ? "电脑操作执行器未安装，请前往设置检查。" :
    missing.length ? `请在系统设置中允许${missing.join("、")}。` :
    !state.enabled ? "电脑操作未启用。" : undefined;
  const clear = canClear && (hasHistory || hasPreview) && (
    <Button type="button" variant="outline" onClick={() => run({ op: "clear" })}>
      清除记录
    </Button>
  );

  return (
    <section className={styles.page} aria-label="电脑操作" data-density="compact">
      <ToolToolbar className={styles.head} actions={
        <>
          {stopId && (
            <Button type="button" variant="outline" className={styles.takeover}
              aria-label="停止并接管" title="停止并接管" onClick={() => run({ op: "stop", taskId: stopId })}>
              <Hand aria-hidden /><span>停止并接管</span>
            </Button>
          )}
          <IconButton type="button" aria-label="刷新电脑操作状态" title="刷新电脑操作状态"
            disabled={!canRefresh} onClick={refresh}>
            <RefreshCw aria-hidden />
          </IconButton>
        </>
      }>
        <div className={styles.status} role="status">
          <span className={styles.statusDot} data-tone={statusTone} aria-hidden />
          <span className={styles.phase}>{statusLabel}</span>
        </div>
      </ToolToolbar>
      <div className={styles.body}>
        {(state?.agentName || state?.action) && (
          <p className={styles.activity}>
            {state.agentName && <bdi>{state.agentName}</bdi>}
            {state.action && <bdi>{state.action}</bdi>}
          </p>
        )}
        {stopId && <p className={styles.note}>接管会停止本轮任务，保留已记住的授权。</p>}
        {cloudOn && (
          <FeedbackState compact tone={cloudError ? "error" : cloudPhase === "connecting" ? "loading" : "success"}
            title={["Everon Cloud", cloudPhases[cloudPhase], cloud?.name].filter(Boolean).join(" · ")}
            description={cloudError ? cloud?.error : undefined}
            actions={cloudError && !settingText && settingsAction} />
        )}
        {issue && <FeedbackState compact tone="error" title={issue} />}
        {state?.error && state.error !== issue && <FeedbackState compact tone="error" title={state.error} />}
        {!state && supported && !issue && <FeedbackState compact tone="loading" title="正在读取电脑操作状态…" />}
        {settingText && (
          <FeedbackState compact tone="warning" title={settingText} actions={settingsAction} />
        )}
        {state?.installed && state.locked && <FeedbackState compact tone="warning" title="屏幕已锁定，请先解锁电脑。" />}
        {readyIdle && (
          <FeedbackState tone="empty" title="等待电脑操作"
            description="Agent 操作电脑时，最近的截图和操作记录会显示在这里。" />
        )}
        {hasPreview && (
          <figure className={styles.preview}>
            <Button type="button" variant="outline" className={styles.shot}
              data-zoom={zoom} aria-pressed={zoom}
              aria-label={zoom ? "返回原比例" : "放大截图"}
              title={zoom ? "返回原比例" : "放大截图"}
              onClick={() => setZoom(value => !value)}
              onKeyDown={event => {
                if (!zoom || event.nativeEvent.isComposing) return;
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  setZoom(false);
                  return;
                }
                const movement = {
                  ArrowLeft: [-32, 0], ArrowRight: [32, 0], ArrowUp: [0, -32], ArrowDown: [0, 32],
                }[event.key];
                if (!movement) return;
                event.preventDefault();
                event.currentTarget.scrollBy(movement[0], movement[1]);
              }}>
              <img src={src} alt="最近一次观察截图" />
              <span className={styles.shotIcon} aria-hidden>{zoom ? <Minimize2 /> : <Maximize2 />}</span>
            </Button>
            {!!preview?.at && (
              <figcaption className={styles.caption}>
                <Clock aria-hidden /> 最近截图 {clock.format(preview.at)}{zoom ? " · 原图比例" : ""}
              </figcaption>
            )}
          </figure>
        )}
        {hasApps && (
          <section className={styles.group}>
            <h3>允许的应用</h3>
            <ul className={styles.apps}>
              {allowedApps.map((app, index) => <li key={index}><bdi>{app}</bdi></li>)}
            </ul>
          </section>
        )}
        {hasHistory ? (
          <section className={styles.group}>
            <div className={styles.groupHead}>
              <h3>最近操作</h3>
              {clear}
            </div>
            <ol className={styles.history}>
              {history.map((entry, index) => (
                <li key={entry.at + "-" + index}>
                  <bdi>{entry.label}</bdi>
                  <span>{clock.format(entry.at)}</span>
                  <ManagementBadge tone={entry.status === "failed" ? "danger" : entry.status === "running" ? "progress" : "neutral"}>
                    {statuses[entry.status] ?? entry.status}
                  </ManagementBadge>
                </li>
              ))}
            </ol>
          </section>
        ) : clear && <div>{clear}</div>}
      </div>
    </section>
  );
}
