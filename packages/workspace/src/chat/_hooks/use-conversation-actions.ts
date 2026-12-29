import { useWorkspaceApi } from "../../api";
import { useLayoutEffect, useRef, useState } from "react";
import { SessionError, type AuthClient } from "@best/auth-client";
import {
  updateConversationSchema,
  type LoginResponse,
  type UpdateConversationDto,
} from "@best/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { ApiError } from "@best/api-client";
import { deleteConversation, updateConversation } from "../_lib/chat-api";
import { chatError } from "../_lib/chat-state";
import { applyConversationChange } from "../_lib/conversation-cache";

const stopFirst = "回答正在生成，请先停止生成再删除。";
const signedOut = "登录状态已变化，请重新登录后再试。";

export function useConversationActions(
  auth: AuthClient,
  user: LoginResponse["user"],
  generating: (id: string) => boolean,
  onRemoved: (id: string) => void,
) {
  const { api } = useWorkspaceApi();
  const client = useQueryClient();
  const pending = useRef<AbortController | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const removed = useRef(onRemoved);
  // The active route may change while a management request is in flight.
  useLayoutEffect(() => {
    removed.current = onRemoved;
  }, [onRemoved]);
  useLayoutEffect(() => () => pending.current?.abort(), [user]);

  async function write(id: string, input: UpdateConversationDto | null) {
    if (auth.getSnapshot().user !== user) throw new Error(signedOut);
    if (pending.current) throw new Error("操作正在进行，请稍候。");
    if (!input && generating(id)) throw new Error(stopFirst);
    const request = new AbortController();
    pending.current = request;
    if (!input) setDeleting(id);
    const current = () =>
      !request.signal.aborted && auth.getSnapshot().user === user;
    try {
      let updated = null;
      if (input)
        updated = await updateConversation(api, id, input, request.signal);
      else await deleteConversation(api, id, request.signal);
      if (!current()) throw new Error(signedOut);
      applyConversationChange(client, user.id, id, updated);
      if (!updated) removed.current(id);
    } catch (error) {
      if (!current()) throw new Error(signedOut);
      if (error instanceof SessionError)
        throw new Error("暂时无法验证登录状态，请稍后重试。");
      if (error instanceof ApiError) {
        if (error.status === 409 && !input) throw new Error(stopFirst);
        if (error.status === 404) {
          applyConversationChange(client, user.id, id, null);
          removed.current(id);
        }
      }
      throw new Error(chatError(error, "操作失败，请稍后重试。"));
    } finally {
      pending.current = null;
      if (current() && !input) setDeleting(null);
    }
  }

  return {
    deleting,
    async onUpdateConversation(id: string, input: UpdateConversationDto) {
      const parsed = updateConversationSchema.safeParse(input);
      if (!parsed.success)
        throw new Error("请输入 1 到 100 个字符的对话标题。");
      await write(id, parsed.data);
    },
    onDeleteConversation: (id: string) => write(id, null),
  };
}
