import { Popover } from "@base-ui/react/popover";
import { AUTO_COMPACT_PERCENT, type LiveOutputRate, type LocalAgentUsage } from "@best/contracts";
import { useRef, useState, type Ref } from "react";
import styles from "./context-usage.module.css";

type Reading = {
  usage?: LocalAgentUsage;
  stale?: boolean;
  compressed?: boolean;
  managed?: boolean;
  measuring?: boolean;
  liveOutputRate?: LiveOutputRate;
};

export type ContextUsagePopoverProps = Reading & {
  onReadUsage?: () => void;
  triggerRef?: Ref<HTMLButtonElement>;
  side?: boolean;
  compacting?: boolean;
  compact?: () => void;
  compactDisabledReason?: string;
  autoCompact?: boolean;
  setAutoCompact?: (enabled: boolean) => void;
};

const counts = new Intl.NumberFormat("zh-CN");
const ratios = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 1 });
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

function speedLabel(rate: number, estimated = false) {
  return (estimated ? "约 " : "") + (rate < 0.05 ? "<0.1" : rate.toFixed(1)) + " tok/s";
}

function outputReading({ liveOutputRate: live, usage, measuring, stale, compressed }: Reading) {
  if (live) {
    const title = "按最近六秒的模型输出分片估算，工具执行和等待审批时暂停";
    switch (live.phase) {
      case "approval": return { title, value: "等待审批 · 已暂停" };
      case "tool": return { title, value: "工具执行中 · 已暂停" };
      case "waiting": return { title, value: "等待模型输出" };
      case "sampling": return { title, value: "采样中…" };
      case "generating": return { title, value: speedLabel(live.tokensPerSecond, true) };
    }
  }
  if (!stale && usage?.tokensPerSecond !== undefined) {
    const title = usage.speedSource === "decode"
      ? "本轮输出 Token 数 ÷ 各步骤模型生成耗时，不含首字等待、工具执行及审批"
      : usage.speedSource === "stream" ? "按本轮各段实际输出估算，不含工具执行及审批"
        : "按本轮模型请求耗时计算";
    return { title, value: speedLabel(usage.tokensPerSecond, usage.speedSource === "stream") };
  }
  const value = measuring ? "等待模型输出" : compressed ? "待下一轮生成" : "暂无有效读数";
  return { title: value, value };
}

export function ContextUsageStats({
  usage,
  stale,
  compressed,
  managed,
  measuring,
  liveOutputRate,
  popup,
}: Reading & { popup?: boolean }) {
  const speed = outputReading({ liveOutputRate, usage, measuring, stale, compressed });
  const { used, window, estimated, input, cached } = usage ?? {};
  const cacheRatio = cached !== undefined && input && cached <= input
    ? ratios.format(cached / input)
    : undefined;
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
      {stale && !compressed && <p>{liveOutputRate ? "用量为上次记录，速度为本轮采样" : "上次记录，当前轮次尚未更新"}</p>}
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
      {(usage?.total !== undefined || (popup && (usage || measuring || liveOutputRate))) && (
        <dl className={styles.consumption} aria-label="消耗（Token）">
          {usage?.total !== undefined && (
            <>
              <dt>{perTurn ? (stale ? "上次消耗" : "本轮消耗") : "累计消耗"}</dt>
              <dd>{count(usage.total)}</dd>
              <dt>输入</dt>
              <dd>{count(input)}</dd>
              <dt>输出</dt>
              <dd>{count(usage.output)}</dd>
            </>
          )}
          {(popup || cached !== undefined) && (
            <>
              <dt>缓存命中</dt>
              <dd title="已包含在输入 Token 中，百分比按输入量计算">
                {cached === undefined
                  ? (measuring ? "统计中" : "未上报")
                  : count(cached)}
                {popup && cacheRatio && <span className={styles.ratio}> · {cacheRatio}</span>}
              </dd>
            </>
          )}
          {popup && (
            <>
              <dt>输出速度</dt>
              <dd title={speed.title} data-rate-phase={liveOutputRate?.phase}>{speed.value}</dd>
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
          if (next) {
            setPane(host.current?.closest("[data-model-pane]") ?? undefined);
            props.onReadUsage?.();
          }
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
                measuring={props.measuring}
                liveOutputRate={props.liveOutputRate}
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
