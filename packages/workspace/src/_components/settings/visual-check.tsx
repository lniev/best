import { Button, IconButton } from "@best/ui/button";
import { Input } from "@best/ui/input";
import { RotateCcw } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { ManagementBadge } from "../management";
import styles from "./visual-check.module.css";

const pairs = [
  ["聊天正文", "text-body", "surface-canvas", 4.5],
  ["侧栏说明", "text-muted", "surface-sidebar", 4.5],
  ["选中行", "text-secondary", "surface-selected", 4.5],
  ["主按钮", "action-on-primary", "action-primary", 4.5],
  ["链接", "link", "surface-canvas", 4.5],
  ["错误提示", "danger", "surface-elevated", 4.5],
  ["输入框边界", "border-input", "surface-field", 3],
  ["键盘焦点", "focus", "surface-canvas", 3],
] as const;

// Only compare opaque, resolved sRGB colors. Translucent layers need a composited screenshot.
function luminance(color: string) {
  const rgb = /^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/.exec(color);
  if (!rgb) return null;
  const [r, g, b] = rgb.slice(1).map(channel => {
    const x = Number(channel) / 255;
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  });
  return r * 0.2126 + g * 0.7152 + b * 0.0722;
}

function contrast(element: HTMLElement) {
  const style = getComputedStyle(element);
  const a = luminance(style.color);
  const b = luminance(style.backgroundColor);
  if (a === null || b === null) return null;
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const example = "查看当前分支 · Everon";
const weights = [
  ["400", "正文、会话和文件名", "body"],
  ["500", "项目名、按钮和标签", "control"],
  ["600", "标题和重点文字", "section"],
] as const;
export function VisualCheck({ light }: { light: boolean }) {
  const list = useRef<HTMLDListElement>(null);
  const [ratios, setRatios] = useState<(number | null)[]>([]);
  const [text, setText] = useState(example);
  const [saved, setSaved] = useState(false);

  useLayoutEffect(() => {
    if (list.current) setRatios(Array.from(list.current.querySelectorAll<HTMLElement>("[data-pair]"), contrast));
  }, [light]);

  return (
    <div className={styles.check}>
      <h2>颜色对比度</h2>
      <p>按当前预览主题实测。文字至少 4.5∶1，必要边界和焦点至少 3∶1。</p>
      <dl ref={list} className={styles.pairs}>
        {pairs.map(([label, foreground, background, minimum], i) => {
          const ratio = ratios[i];
          const passed = ratio != null && ratio >= minimum;
          return (
            <div key={foreground} title={`--ev-${foreground} / --ev-${background}`}>
              <dt>
                <span aria-hidden data-pair="" style={{
                  color: `var(--ev-${foreground})`, backgroundColor: `var(--ev-${background})`,
                }}>{minimum === 3 ? "▢" : "Aa"}</span>
                {label}
              </dt>
              <dd>
                {ratio != null && <span>{ratio.toFixed(2)}∶1</span>}
                <ManagementBadge tone={passed ? "success" : "warning"}>
                  {ratio == null ? "需复核" : passed ? "通过" : "需调整"}
                </ManagementBadge>
              </dd>
            </div>
          );
        })}
      </dl>
      <h2>字重与窄屏</h2>
      <p>同一段文字以 13px 展示三档字重。可输入中英文或长文件名，按 Tab 检查焦点顺序。</p>
      <div className={styles.controls}>
        <Input aria-label="检查标题" value={text} onChange={event => {
          setText(event.target.value);
          setSaved(false);
        }} />
        <Button disabled={!text.trim()} onClick={() => setSaved(true)}>应用示例</Button>
        <IconButton aria-label="还原标题" onClick={() => { setText(example); setSaved(false); }}>
          <RotateCcw aria-hidden />
        </IconButton>
      </div>
      <p role="status">{saved ? "已应用 · " : ""}{text.trim() || "请输入标题"}</p>
      <div className={styles.weights} aria-label="字重对比" role="group">
        {weights.map(([weight, usage, token]) => (
          <div key={weight}>
            <span>{weight} · {usage}</span>
            <bdi data-weight={weight}
              style={{ font: `var(--ev-type-${token})`, fontSize: "13px", lineHeight: "20px" }}>
              {text.trim() || example}
            </bdi>
          </div>
        ))}
      </div>
    </div>
  );
}
