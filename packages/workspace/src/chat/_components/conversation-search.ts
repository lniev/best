type SearchKey = Pick<
  KeyboardEvent,
  | "key"
  | "ctrlKey"
  | "metaKey"
  | "altKey"
  | "shiftKey"
  | "defaultPrevented"
  | "repeat"
  | "isComposing"
  | "keyCode"
>;

export function isConversationSearchKey(
  platform: string | undefined,
  event: SearchKey,
) {
  if (
    event.defaultPrevented ||
    event.repeat ||
    event.isComposing ||
    event.keyCode === 229 ||
    event.altKey ||
    event.shiftKey ||
    event.key.toLowerCase() !== "k"
  )
    return false;

  return (
    (platform === "darwin" && event.metaKey && !event.ctrlKey) ||
    (platform === "win32" && event.ctrlKey && !event.metaKey)
  );
}
