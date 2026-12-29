import { useCallback } from "react";
import type { ExecutionImage, LocalContext } from "@best/contracts";
import { withImageReference } from "./image-results";
import { useStableAction } from "./use-turn-actions";

// Decoding the original image may finish after switching agents or chats.
// Compare the initiating scope with the latest committed draft before attaching.
export function useGeneratedDraft(
  scope: string | undefined,
  items: LocalContext[],
  attach: (next: LocalContext[]) => void,
  fill: (text: string) => void,
  disabled: boolean,
  images: boolean,
  empty: boolean,
) {
  const apply = useStableAction((source: string | undefined, value: ExecutionImage | string) => {
    if (!source || source !== scope || disabled) throw new Error("当前会话已变化，请重新选择图片");
    if (typeof value === "string") {
      if (empty) fill(value);
      return;
    }
    if (!images) throw new Error("当前模型不支持图片");
    attach(withImageReference(items, value.dataUrl));
  });
  const reference = useCallback((image: ExecutionImage) => apply(scope, image), [apply, scope]);
  const retry = useCallback((text: string) => apply(scope, text), [apply, scope]);
  return {
    onReference: !disabled && images ? reference : undefined,
    onRetry: !disabled && empty ? retry : undefined,
  };
}
