import type { RefObject } from "react";
import { Button } from "@best/ui/button";
import { LoaderCircle, RefreshCw } from "lucide-react";
import type { AvailableModel } from "@best/contracts";
import type { ChatViewProps } from "../_lib/chat-view";
import { ModelPicker, type ModelChoice } from "./model-picker/index";
import styles from "./model-picker/picker.module.css";

type ModelProps = Pick<
  ChatViewProps,
  "model" | "onSelectModel" | "onReloadModels" | "sending"
> & { form: RefObject<HTMLFormElement | null> };

export function ChatModelControl({ model, onSelectModel, onReloadModels, sending }: ModelProps) {
  if (!model) return null;
  if (model.kind === "select") {
    const label = model.selected?.name ?? (model.revoked ? "模型不可用，请重选" : "请选择模型");
    const choice = ({ id, name, reasoningEfforts }: AvailableModel): ModelChoice => ({
      id, name, efforts: model.onReasoningEffort ? reasoningEfforts : undefined,
    });
    return (
      <ModelPicker
        agentId="cloud"
        agentName="Everon Cloud"
        models={model.options.map(choice)}
        model={model.selected && choice(model.selected)}
        displayName={label}
        triggerLabel={model.selected ? "选择模型：" + label : label}
        triggerTitle={sending ? "选择下一轮使用的模型" : undefined}
        disabled={false}
        canRefresh
        refreshing={!!model.refreshing}
        refresh={onReloadModels}
        explicitEfforts
        effort={model.reasoningEffort ?? "none"}
        configure={({ effort }) => {
          const value = model.selected?.reasoningEfforts?.find(item => item === effort);
          if (value) model.onReasoningEffort?.(value);
        }}
        choose={onSelectModel}
      />
    );
  }
  const loading = model.kind === "loading";
  const failed = model.kind === "error";
  return (
    <div className={styles.status} role="status" data-density="compact">
      {loading ? (
        <><LoaderCircle aria-hidden className={styles.spin} />正在加载模型…</>
      ) : (
        <>
          <span>{failed ? "模型加载失败" : "暂无可用模型，请联系管理员"}</span>
          <Button variant="ghost" type="button" onClick={onReloadModels}>
            <RefreshCw aria-hidden />{failed ? "重试" : "刷新"}
          </Button>
        </>
      )}
    </div>
  );
}
