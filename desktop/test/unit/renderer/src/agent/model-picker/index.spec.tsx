import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import {
  effortLabel,
  ModelPicker,
  type ModelChoice,
} from "../../../../../../src/renderer/src/agent/model-picker";
import { effortSliderLevels } from "../../../../../../src/renderer/src/agent/model-picker/effort-levels";
import { EffortSlider } from "../../../../../../src/renderer/src/agent/model-picker/effort-slider";

const kimi = {
  id: "kimi-code/k3",
  name: "K3",
  defaultEffort: "high",
  efforts: ["high", "max", "low", "high"],
};

it("orders only the reported stops, keeping the agent default distinct from explicit high", () => {
  const stops = effortSliderLevels(kimi);
  expect(stops.map((s) => s.label)).toEqual(["默认", "低", "高", "最高"]);
  expect(effortSliderLevels({ ...kimi, efforts: [] })).toEqual([]);
  expect(
    effortSliderLevels({ ...kimi, efforts: ["on", "high"] }).map(
      (s) => s.label,
    ),
  ).toEqual(["默认", "开启", "高"]);
  expect(
    effortSliderLevels({
      ...kimi,
      efforts: ["xhigh", "minimal", "default", "ultra", "none"],
    }).map((s) => s.label),
  ).toEqual(["默认", "关闭", "最低", "极高", "超高"]);
  expect(
    effortLabel("extended", {
      ...kimi,
      effortLabels: [{ value: "extended", label: "扩展" }],
    }),
  ).toBe("扩展");
  const html = renderToStaticMarkup(
    <EffortSlider stops={stops} value="high" onChange={() => {}} />,
  );
  expect(html).toContain('aria-valuenow="2"');
  expect(html).toContain('aria-valuemax="3"');
  expect(html).toContain('aria-valuetext="高"');
  expect(html.match(/data-effort-stop=/g)).toHaveLength(4);
});

function trigger(model: ModelChoice, side = false) {
  return renderToStaticMarkup(
    <ModelPicker
      agentId="kimi"
      agentName="Kimi Code"
      models={[model]}
      model={model}
      disabled={false}
      canRefresh
      refreshing={false}
      refresh={() => {}}
      configure={() => {}}
      choose={() => {}}
      side={side}
      effort="high"
      fast
    />,
  );
}

it("keeps the two triggers concise and avoids displaying capabilities absent from the selected model", () => {
  const main = trigger({ id: "default", name: "使用本机默认模型" });
  expect(main).toContain('aria-label="选择模型 · 默认"');
  expect(main).not.toMatch(/使用本机|高|Fast/);
  const side = trigger({ ...kimi, supportsFast: true }, true);
  expect(side).toContain('aria-label="侧边聊天模型"');
  expect(side).toContain('title="K3 · 高 · Fast"');
});
