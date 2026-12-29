"use client";

import { useParams, useRouter } from "next/navigation";
import { ChatScreen } from "@best/workspace";
import { useSession } from "@best/workspace/session";
import { mountPluginAppControls } from "@best/workspace/plugin-app-controls";
import { sessionPluginHost } from "./web-plugin-host";

export default function ChatClient() {
  const { auth } = useSession();
  return (
    <ChatScreen
      enableMcp
      pluginHost={sessionPluginHost(auth, mountPluginAppControls)}
      id={useParams().id}
      router={useRouter()}
    />
  );
}
