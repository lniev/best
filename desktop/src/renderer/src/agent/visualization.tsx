import { HtmlPreview } from "@best/workspace/html-preview";
import { visualizationOrigin } from "../../../shared/visualizations";

export function Preview({ taskId, index, name }: { taskId: string; index: number; name: string }) {
  return (
    <HtmlPreview name={name} source={{ kind: "project", url: visualizationOrigin + "/" + taskId + "/" + index }} />
  );
}
