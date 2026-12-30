import { Languages } from "lucide-react";
import { useExtensionSlots } from "../../session";
import { useSummaryTranslation } from "../_hooks/use-summary-translation";
import styles from "./summary-translation.module.css";

export function SummaryTranslation({
  text,
  onChange,
}: {
  text: string;
  onChange: (translation: string | undefined) => void;
}) {
  const translation = useSummaryTranslation(text, onChange);
  const requestLogin = useExtensionSlots()?.requestLogin;
  if (requestLogin && text.trim()) {
    return (
      <div className={styles.translation} data-summary-translation="">
        <button type="button" onClick={requestLogin}>
          <Languages size={14} aria-hidden />
          翻译成中文
        </button>
      </div>
    );
  }
  if (!translation) return null;
  const { step, prepare, confirm, cancel, toggle } = translation;
  return (
    <div className={styles.translation} data-summary-translation="">
      {step.phase === "idle" ? (
        <>
          <button type="button" onClick={() => void prepare()}>
            <Languages size={14} aria-hidden />
            翻译成中文
          </button>
          {step.error && <span role="status">{step.error}</span>}
        </>
      ) : step.phase === "ready" ? (
        <button type="button" onClick={toggle}>
          <Languages size={14} aria-hidden />
          {step.showing ? "查看原文" : "查看译文"}
        </button>
      ) : (
        <>
          {step.phase === "confirm" ? (
            <>
              <span role="status">
                将这组公开摘要发送至 Best Cloud，由 <bdi>{step.model.name}</bdi> 翻译，可能消耗模型额度。
              </span>
              <button type="button" className={styles.confirm} onClick={() => void confirm()}>
                确认翻译
              </button>
            </>
          ) : (
            <span role="status">
              {step.phase === "loading" ? "正在获取翻译模型…" : "正在翻译…"}
            </span>
          )}
          <button type="button" onClick={cancel}>取消</button>
        </>
      )}
    </div>
  );
}
