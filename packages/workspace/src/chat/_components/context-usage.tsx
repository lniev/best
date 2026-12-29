import { Popover } from "@base-ui/react/popover";
import { AUTO_COMPACT_PERCENT, type LocalAgentUsage } from "@best/contracts";
import { useRef, useState, type Ref } from "react";
import styles from "./context-usage.module.css";

type Reading = {
  usage?: LocalAgentUsage;
  stale?: boolean;
  compressed?: boolean;
  managed?: boolean;
};

export type ContextUsagePopoverProps = Reading & {
  triggerRef?: Ref<HTMLButtonElement>;
  side?: boolean;
  compacting?: boolean;
  compact?: () => void;
  compactDisabledReason?: string;
  autoCompact?: boolean;
  setAutoCompact?: (enabled: boolean) => void;
};

const counts = new Intl.NumberFormat("zh-CN");
const count = (value?: number) =>
  value === undefined ? "—" : counts.format(value);

function percentage(usage?: LocalAgentUsage) {
  if (!usage?.window || usage.used === undefined) return undefined;
  // Avoid showing 90% before the automatic compaction threshold is reached.
  return Math.min(100, Math.floor((usage.used * 100) / usage.window));
}

function level(percent?: number) {
  if (percent === undefined || percent < 70) return undefined;
  return percent < AUTO_COMPACT_PERCENT ? "warn" : "danger";
}

export function ContextUsageStats({
  usage,
  stale,
  compressed,
  managed,
  popup,
}: Reading & { popup?: boolean }) {
  const { used, window, estimated, tokensPerSecond } = usage ?? {};
  const percent = percentage(usage);
  const perTurn = (usage?.scope ?? (managed ? "turn" : "session")) === "turn";
  const remaining =
    window && used !== undefined ? Math.max(0, window - used) : undefined;
  return (
    <div className={styles.stats} data-level={level(percent)}>
      <div className={styles.heading}>
        <strong>上下文用量</strong>
        <span>
          {percent === undefined
            ? "—"
            : (estimated ? "约 " : "") + percent + "%"}
        </span>
      </div>
      {stale && !compressed && <p>上次记录，当前轮次尚未更新</p>}
      {percent !== undefined && (
        <progress aria-label="上下文用量" value={percent} max={100} />
      )}
      {compressed && (
        <p>
          {percent === undefined
            ? "已压缩，等待新的窗口用量"
            : "已完成上下文压缩"}
        </p>
      )}
      {!compressed && percent === undefined && (
        <p>{usage ? "暂未获得完整的上下文窗口用量" : "尚未收到用量数据"}</p>
      )}
      {(window !== undefined || used !== undefined) && (
        <dl aria-label="上下文窗口（Token）">
          <dt>已用{estimated && "（估算）"}</dt>
          <dd>{count(used)}</dd>
          <dt>剩余</dt>
          <dd>{count(remaining)}</dd>
          <dt>窗口</dt>
          <dd>{count(window)}</dd>
        </dl>
      )}
      {usage?.total !== undefined && (
        <dl className={styles.consumption} aria-label="消耗（Token）">
          <dt>{perTurn ? (stale ? "上次消耗" : "本轮消耗") : "累计消耗"}</dt>
          <dd>{count(usage?.total)}</dd>
          <dt>输入</dt>
          <dd>{count(usage?.input)}</dd>
          <dt>输出</dt>
          <dd>{count(usage?.output)}</dd>
          {popup && (
            <>
              <dt>输出速度</dt>
              <dd title="本轮平均输出速度">
                {!stale && tokensPerSecond !== undefined
                  ? tokensPerSecond.toFixed(1) + " tok/s"
                  : "—"}
              </dd>
            </>
          )}
          {!popup && usage?.cached !== undefined && (
            <>
              <dt>缓存命中</dt>
              <dd>{count(usage.cached)}</dd>
            </>
          )}
          {!popup && usage?.reasoning !== undefined && (
            <>
              <dt>推理</dt>
              <dd>{count(usage.reasoning)}</dd>
            </>
          )}
        </dl>
      )}
    </div>
  );
}

export function ContextUsagePopover(props: ContextUsagePopoverProps) {
  const {
    usage,
    autoCompact,
    setAutoCompact,
    compact,
    compactDisabledReason,
    compacting,
  } = props;
  const host = useRef<HTMLDivElement>(null);
  const [pane, setPane] = useState<Element>();
  const [open, setOpen] = useState(false);
  const percent = percentage(usage);
  const manual = !!(compact || compactDisabledReason || compacting);
  return (
    <div
      className={styles.host}
      ref={host}
      data-context-usage=""
      data-side-chat={props.side || undefined}
    >
      <Popover.Root
        open={open}
        onOpenChange={(next) => {
          if (next)
            setPane(host.current?.closest("[data-model-pane]") ?? undefined);
          setOpen(next);
        }}
      >
        <Popover.Trigger
          type="button"
          ref={props.triggerRef}
          className={styles.trigger}
          data-level={level(percent)}
          aria-label="上下文用量"
          title="上下文用量"
        >
          <svg
            viewBox="0 0 20 20"
            fill="none"
            stroke="currentColor"
            aria-hidden
          >
            <circle cx="10" cy="10" r="7" opacity=".38" />
            {percent !== undefined && (
              <circle
                cx="10"
                cy="10"
                r="7"
                strokeWidth="2.6"
                pathLength="100"
                strokeDasharray={percent + " 100"}
                transform="rotate(-90 10 10)"
              />
            )}
          </svg>
        </Popover.Trigger>
        <Popover.Portal container={host}>
          <Popover.Positioner
            className={styles.position}
            positionMethod="fixed"
            side="top"
            align="center"
            sideOffset={6}
            collisionBoundary={pane}
            collisionPadding={8}
            collisionAvoidance={{
              side: "none",
              align: "shift",
              fallbackAxisSide: "none",
            }}
          >
            <Popover.Popup className={styles.popup} aria-label="上下文用量">
              <ContextUsageStats
                usage={usage}
                compressed={props.compressed}
                stale={props.stale}
                managed={props.managed}
                popup
              />
              <div className={styles.actions}>
                {props.managed ? (
                  <p>上下文压缩由服务自动管理</p>
                ) : (
                  <>
                    {autoCompact !== undefined && (
                      <button
                        type="button"
                        role="switch"
                        aria-label="自动压缩"
                        aria-checked={autoCompact}
                        title={
                          "上下文用量达到 " +
                          AUTO_COMPACT_PERCENT +
                          "% 时自动压缩"
                        }
                        disabled={!setAutoCompact}
                        className={styles.automatic}
                        onClick={() => setAutoCompact?.(!autoCompact)}
                      >
                        自动压缩
                        <span>{AUTO_COMPACT_PERCENT}%</span>
                        <i aria-hidden />
                      </button>
                    )}
                    {manual ? (
                      <button
                        type="button"
                        className={styles.compact}
                        disabled={!compact || compacting}
                        title={compactDisabledReason}
                        onClick={() => {
                          setOpen(false);
                          compact?.();
                        }}
                      >
                        {compacting ? "正在压缩…" : "立即压缩上下文"}
                      </button>
                    ) : (
                      <p>当前 Agent 不支持手动压缩</p>
                    )}
                    {!compacting && compactDisabledReason && (
                      <p>{compactDisabledReason}</p>
                    )}
                  </>
                )}
              </div>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );
}
