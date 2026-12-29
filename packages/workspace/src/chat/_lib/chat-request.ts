import { Chat } from "@ai-sdk/react";
import type { SendMessageDto, SendPluginMessage } from "@best/contracts";
import type { ChatTransport, UIMessage } from "ai";
import type { Turn } from "./chat-state";

// One SDK instance per submission. Its callbacks cannot update the next turn.
function createRequest(id: string | null, transport: ChatTransport<UIMessage>) {
  const controller = new AbortController();
  let submitted = false;
  let status: Turn["status"] = "failed";
  const chat = new Chat({
    transport,
    onFinish({ isAbort, isDisconnect, isError, finishReason }) {
      if (isAbort) status = "stopped";
      else if (!isDisconnect && !isError && finishReason === "stop")
        status = "completed";
    },
  });

  return {
    chat,
    id,
    signal: controller.signal,
    stop() {
      controller.abort();
      void chat.stop();
    },
    async send(
      conversationId: string,
      input: SendMessageDto | SendPluginMessage,
    ) {
      controller.signal.throwIfAborted();
      if (submitted) throw new Error("本轮消息已发送。");
      submitted = true;
      const question =
        "content" in input
          ? {
              id: input.clientMessageId,
              role: "user" as const,
              parts: [{ type: "text" as const, text: input.content }],
            }
          : undefined;
      await chat.sendMessage(question, { body: { conversationId, input } });
      return status;
    },
  };
}

export function createRequestGate() {
  type Request = ReturnType<typeof createRequest>;
  let current: Request | undefined;
  function cancel() {
    const request = current;
    current = undefined;
    request?.stop();
  }
  return {
    begin(id: string | null, transport: ChatTransport<UIMessage>) {
      if (current) return;
      current = createRequest(id, transport);
      return current;
    },
    owns: (request: Request) => current === request,
    hasChat: (chat: Request["chat"]) => current?.chat === chat,
    activeIn: (id: string) => current?.id === id,
    finish(request: Request) {
      if (current === request) current = undefined;
    },
    routeChanged(id: string | null) {
      if (current && current.id !== id) cancel();
    },
    stop: () => current?.stop(),
    cancel,
  };
}
