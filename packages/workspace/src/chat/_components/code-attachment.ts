import { cloudAttachmentsSchema, type CloudAttachment } from "@best/contracts";

// Read offsets from the rendered text only. Shiki can split one logical line
// between many nested spans, so DOM node indexes are not source line numbers.
export function addCodeAttachment(
  element: HTMLElement,
  source: string,
  language: string,
  attachments: CloudAttachment[],
  change: (next: CloudAttachment[]) => void,
) {
  const selection = element.ownerDocument.getSelection();
  let offset = 0;
  let text = source;
  if (selection && !selection.isCollapsed && selection.rangeCount) {
    const range = selection.getRangeAt(0);
    if (
      selection.rangeCount !== 1 ||
      !element.contains(range.startContainer) ||
      !element.contains(range.endContainer)
    )
      return "请在当前代码块内选择文本。";
    const prefix = range.cloneRange();
    prefix.selectNodeContents(element);
    prefix.setEnd(range.startContainer, range.startOffset);
    offset = prefix.toString().length;
    text = range.toString();
    if (!text.trim() || source.slice(offset, offset + text.length) !== text)
      return "选区已变化，请重新选择代码。";
  }
  if (attachments.length >= 10) return "最多添加 10 个附件。";
  const first = source.slice(0, offset).split("\n").length;
  const last = first + text.replace(/\n$/, "").split("\n").length - 1;
  const lang = language || "text";
  const safe = lang.replace(/[^a-zA-Z0-9_-]/g, "-");
  const name = "code-" + safe + "-L" + first + "-L" + last + ".txt";
  if (attachments.some((file) => file.name === name))
    return "已有同名附件，请先移除后再添加。";
  const excerpt =
    "[代码片段 · " + lang + " · 第 " + first + "–" + last + " 行]\n" + text;
  if (excerpt.length > 32768) return "代码片段过长，请缩小选区。";
  const next = cloudAttachmentsSchema.safeParse([
    ...attachments,
    { kind: "text", name, text: excerpt },
  ]);
  if (!next.success) return "请检查代码内容或附件总大小。";
  change(next.data);
  return "已加入第 " + first + "–" + last + " 行";
}
