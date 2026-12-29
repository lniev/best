import { createContext, useContext } from "react";
import type { ChatPluginTasks } from "../../_lib/plugin-host";

export const ChatPluginContext = createContext<ChatPluginTasks | undefined>(
  undefined,
);

export function useChatPluginTasks() {
  return useContext(ChatPluginContext);
}
