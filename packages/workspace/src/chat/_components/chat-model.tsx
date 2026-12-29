import type { RefObject } from "react";
import { Menu } from "@base-ui/react/menu";
import { Box, Check, ChevronDown, LoaderCircle, RefreshCw } from "lucide-react";
import type { CloudReasoningEffort } from "@best/contracts";
import type { ChatViewProps } from "../_lib/chat-view";
import styles from "./chat.module.css";

const EFFORT_LABELS: Record<CloudReasoningEffort, string> = {
  none: "关闭",
  low: "低",
  high: "高",
  max: "最高",
};
const EFFORT_ORDER: readonly CloudReasoningEffort[] = [
  "none",
  "low",
  "high",
  "max",
];

type ModelProps = Pick<
  ChatViewProps,
  "model" | "onSelectModel" | "onReloadModels" | "sending"
> & { form: RefObject<HTMLFormElement | null> };

export function ChatModelControl({
  form,
  model,
  onSelectModel,
  onReloadModels,
  sending,
}: ModelProps) {
  if (!model) return null;
  if (model.kind === "select") {
    const label =
      model.selected?.name ??
      (model.revoked ? "模型不可用，请重选" : "请选择模型");
    const declared = new Set(model.selected?.reasoningEfforts ?? []);
    const efforts = EFFORT_ORDER.filter((item) => declared.has(item));
    const effort = model.reasoningEffort ?? "none";
    const onEffort = model.onReasoningEffort;
    const showEffort = efforts.length > 0 && typeof onEffort === "function";
    const pickEffort = (value: unknown) => {
      const choice = efforts.find((item) => item === value);
      if (choice) onEffort?.(choice);
    };
    return (
      <Menu.Root>
        <Menu.Trigger
          className={styles.model}
          type="button"
          aria-label={model.selected ? `选择模型：${label}` : label}
          title={sending ? "选择下一轮使用的模型" : label}
        >
          <Box aria-hidden />
          <span>
            {label}
            {showEffort && effort !== "none"
              ? " · " + EFFORT_LABELS[effort]
              : ""}
          </span>
          <ChevronDown aria-hidden />
        </Menu.Trigger>
        <Menu.Portal container={form}>
          <Menu.Positioner
            className={styles.positioner}
            positionMethod="fixed"
            side="top"
            align="end"
            sideOffset={4}
            collisionPadding={10}
          >
            <Menu.Popup
              className={`${styles.menu} ${styles.models}`}
              aria-label="选择模型"
            >
              <div className={styles.modelHeading}>
                Best Cloud · 模型
                <Menu.Item
                  aria-label="刷新模型"
                  title="刷新模型"
                  closeOnClick={false}
                  onClick={onReloadModels}
                >
                  <RefreshCw aria-hidden />
                </Menu.Item>
              </div>
              <Menu.RadioGroup
                className={styles.modelChoices}
                value={model.selected?.id ?? ""}
                onValueChange={onSelectModel}
              >
                {model.options.map((item) => (
                  <Menu.RadioItem key={item.id} value={item.id} closeOnClick>
                    <span>{item.name}</span>
                    <Menu.RadioItemIndicator>
                      <Check aria-hidden />
                    </Menu.RadioItemIndicator>
                  </Menu.RadioItem>
                ))}
              </Menu.RadioGroup>
              {showEffort && (
                <div className={styles.effortSection}>
                  <div className={styles.modelHeading}>思考强度</div>
                  <Menu.RadioGroup
                    className={styles.effort}
                    aria-label="思考强度"
                    value={effort}
                    onValueChange={pickEffort}
                  >
                    {efforts.map((item) => (
                      <Menu.RadioItem
                        key={item}
                        value={item}
                        label={EFFORT_LABELS[item]}
                        closeOnClick={false}
                      >
                        {EFFORT_LABELS[item]}
                      </Menu.RadioItem>
                    ))}
                  </Menu.RadioGroup>
                </div>
              )}
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
    );
  }
  if (model.kind === "loading") {
    return (
      <span className={styles.modelStatus} role="status">
        <LoaderCircle aria-hidden className={styles.spin} />
        正在加载模型…
      </span>
    );
  }
  const failed = model.kind === "error";
  return (
    <div className={styles.modelStatus} role="status">
      <span>{failed ? "模型加载失败" : "暂无可用模型，请联系管理员"}</span>
      <button type="button" onClick={onReloadModels}>
        <RefreshCw aria-hidden />
        {failed ? "重试" : "刷新"}
      </button>
    </div>
  );
}
