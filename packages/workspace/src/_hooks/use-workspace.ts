import { useState } from "react";
import type { LocalViewPreference } from "../session";
import { useAppearance } from "./use-appearance";
import {
  useChatWorkspace,
  type WorkspaceOptions,
} from "../chat/_hooks/use-chat-workspace";

export type WorkspaceView =
  | "chat"
  | "today"
  | "resources"
  | "skills"
  | "localAgent"
  | "settings";

export function useWorkspace(
  options: WorkspaceOptions,
  localView?: LocalViewPreference,
) {
  // Keep the same chat subscription through view changes and URL promotion.
  const { onLogout, logoutStatus, cancelQueue, ...chat } =
    useChatWorkspace(options);
  const [view, setView] = useState<WorkspaceView>(() =>
    options.routeId === null && localView?.read(options.user.id)
      ? "localAgent"
      : "chat",
  );
  const [skillsMounted, setSkillsMounted] = useState(false);
  const [lastChat, setLastChat] = useState<"chat" | "localAgent">(
    view === "localAgent" ? "localAgent" : "chat",
  );
  const theme = useAppearance(options.user.id);

  return {
    chat,
    userId: String(options.user.id),
    username: options.user.username,
    cancelQueue,
    onLogout,
    logoutStatus,
    view,
    lastChat,
    skillsMounted,
    selectView(next: WorkspaceView) {
      if (next !== "chat" && next !== "resources") cancelQueue();
      if (next === "chat" || next === "localAgent") {
        localView?.save(options.user.id, next === "localAgent");
        setLastChat(next);
      }
      if (next === "skills") setSkillsMounted(true);
      setView(next);
    },
    ...theme,
  };
}
