import type { ChatMessage } from "@best/contracts";

const QUESTION_CHARS = 160;
const ANSWER_CHARS = 200;
const HIDDEN_ANSWER = "回答已隐藏";
const WAITING_ANSWER = "等待回答…";
const STOPPED_ANSWER = "已停止生成";
const ATTACHMENT_QUESTION = "附件消息";

// Only inspect a bounded prefix so long streaming text is never fully scanned.
function summary(text: string, limit: number): string {
  const head = text.slice(0, limit * 4 + 8);
  const trimmed = head.trim();
  if (trimmed.length <= limit) return trimmed;
  let end = limit;
  const code = trimmed.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return trimmed.slice(0, end);
}

function answerText(message: ChatMessage): string {
  if (message.redacted) return HIDDEN_ANSWER;
  if (message.status === "generating") return WAITING_ANSWER;
  const text = summary(message.content, ANSWER_CHARS);
  if (text) return text;
  if (message.status === "stopped") return STOPPED_ANSWER;
  if (message.status === "failed") return "生成失败";
  return "";
}

export function cloudRailTurns(
  messages: readonly ChatMessage[],
  conversationId: string | null,
): { id: string; bookmarkId: string; question: string; answer: string }[] {
  if (!conversationId) return [];
  const visible = messages.filter(
    (message) => message.conversationId === conversationId,
  );
  const answers = new Map<string, ChatMessage>();
  const clientIdCount = new Map<string, number>();
  for (const message of visible) {
    if (message.role === "user") {
      clientIdCount.set(
        message.clientMessageId,
        (clientIdCount.get(message.clientMessageId) ?? 0) + 1,
      );
    } else if (message.parentId) {
      answers.set(message.parentId, message);
    }
  }
  // Unparented replies may only pair with a unique optimistic question.
  const orphans = new Map<string, ChatMessage[]>();
  for (const message of visible) {
    if (message.role !== "assistant" || message.parentId) continue;
    const key = message.clientMessageId;
    const list = orphans.get(key);
    if (list) list.push(message);
    else orphans.set(key, [message]);
  }
  const turns: {
    id: string;
    bookmarkId: string;
    question: string;
    answer: string;
  }[] = [];
  for (const question of visible) {
    if (question.role !== "user") continue;
    const own = answers.get(question.id);
    const orphan =
      own || clientIdCount.get(question.clientMessageId) !== 1
        ? undefined
        : uniqueOrphan(orphans, question.clientMessageId);
    const reply = own ?? orphan;
    turns.push({
      id: question.id,
      bookmarkId: question.clientMessageId,
      question: questionText(question),
      answer: reply
        ? answerText(reply)
        : orphans.has(question.clientMessageId)
          ? ""
          : WAITING_ANSWER,
    });
  }
  return turns;
}

function questionText(message: ChatMessage): string {
  const text = summary(message.content, QUESTION_CHARS);
  if (text) return text;
  return message.attachmentNames?.length ? ATTACHMENT_QUESTION : "";
}

function uniqueOrphan(
  orphans: ReadonlyMap<string, ChatMessage[]>,
  clientMessageId: string,
): ChatMessage | undefined {
  const list = orphans.get(clientMessageId);
  return list && list.length === 1 ? list[0] : undefined;
}
