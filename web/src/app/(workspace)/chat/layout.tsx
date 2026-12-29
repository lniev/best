import { Suspense, type ReactNode } from "react";
import ChatClient from "./chat-client";

export const metadata = { title: "聊天 · Best" };

export default function ChatLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <Suspense fallback={<p role="status">正在打开聊天…</p>}>
        <ChatClient />
      </Suspense>
      {children}
    </>
  );
}
