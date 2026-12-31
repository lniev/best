import { Suspense, type ReactNode } from "react";
import { FeedbackState } from "@best/workspace/feedback";
import ChatClient from "./chat-client";

export const metadata = { title: "聊天 · Everon" };

export default function ChatLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <Suspense fallback={<FeedbackState className="m-auto" tone="loading" title="正在打开聊天…" />}>
        <ChatClient />
      </Suspense>
      {children}
    </>
  );
}
