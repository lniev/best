import { Button, IconButton } from "@best/ui/button";
import { Check, FileText, Paperclip, Search, ShieldQuestion, Terminal, X } from "lucide-react";
import { useRef, useState } from "react";
import { EveronMark } from "../../brand";
import {
  activityStateLabels, ChatActivityGroup, ChatActivityList,
} from "../../chat/_components/chat-activity";
import { ChatInput, ChatTextArea } from "../../chat/_components/chat-input";
import { ChatQueue } from "../../chat/_components/chat-queue";
import {
  ChatQuestion, ChatReplyMeta, CopyReply, MessageColumn, ReplyBody, ReplyProgress,
} from "../../chat/_components/message-view";
import styles from "./chat-preview.module.css";

export const chatStates = {
  partial: "部分失败", processing: "处理中", reading: "读取文件", searching: "搜索",
  running: "执行中", approval: "等待审批",
  completed: "已完成", failed: "失败", stopped: "已停止",
};
export type Execution = keyof typeof chatStates;

export function previewTool(state: Execution) {
  switch (state) {
    case "reading": return { icon: FileText, label: "读取文件", name: "读取审批组件" };
    case "searching": return { icon: Search, label: "搜索", name: "搜索侧栏宽度配置" };
    case "running": return { icon: Terminal, label: "执行命令", name: "检查窄屏布局" };
  }
}

const results = {
  partial: "宽屏下按钮完整可见。**窄屏检查未通过**，右侧按钮被裁切了 8 px。",
  completed: "已验证 **主聊天** 和 **侧边聊天**，在 `360 px` 宽度下仍可操作。",
  processing: "布局检查已结束，接下来整理结果。",
  reading: "先确认审批按钮在组件中的位置。",
  searching: "接下来定位侧栏的宽度限制。",
  running: "我会运行布局检查，对比宽屏和窄屏下的按钮位置。",
  stopped: "已停止检查。已完成的步骤保留在上方。",
  failed: "预览服务未响应，未能完成检查。",
  approval: "需要运行一次布局检查，才能确认按钮是否完整可见。",
};
const sampleFile = "审批面板.png";
type Prompt = { id: string; text: string; attachment?: string };

// Keep the demo independent of active conversations, permissions and transports.
export function ChatPreview({ state, change }: {
  state: Execution;
  change(next: Execution): void;
}) {
  const [prompt, setPrompt] = useState<Prompt>({
    id: "0", text: "检查侧边聊天的审批按钮有没有被遮挡。", attachment: sampleFile,
  });
  const [draft, edit] = useState("");
  const [attached, attach] = useState(false);
  const [queue, setQueue] = useState<Prompt[]>([]);
  const sequence = useRef(0);
  const field = useRef<HTMLTextAreaElement>(null);
  const tool = previewTool(state);
  const running = !!tool || state === "processing";
  const waiting = state === "approval";
  const ready = !waiting && (!!draft.trim() || attached);
  const answer = results[state];
  const steps = [
    { label: "读取文件", icon: FileText, name: "读取布局配置", state: state === "failed" ? "failed" : "completed" },
    { ...(tool ?? { label: "检查布局", icon: Terminal, name: "检查窄屏布局" }), awaitingApproval: waiting,
      statusLabel: waiting ? "等待审批" : undefined,
      state: waiting ? "pending" : tool ? "running" : state === "stopped" ? "cancelled" :
        state === "completed" || state === "processing" ? "completed" : "failed" },
  ] as const;

  function send() {
    if (!ready) return;
    const item = { id: String(++sequence.current), text: draft.trim(), attachment: attached ? sampleFile : undefined };
    if (running) setQueue(items => [...items, item]);
    else {
      setPrompt(item);
      change("running");
    }
    edit("");
    attach(false);
    field.current?.focus({ preventScroll: true });
  }

  function finish(next: "stopped" | "completed") {
    if (next === "completed" && queue.length) {
      setPrompt(queue[0]);
      setQueue(queue.slice(1));
      change("running");
    } else {
      setQueue([]);
      change(next);
    }
  }

  return (
    <div className={styles.chat} data-chat-preview="">
      <MessageColumn>
        <ChatQuestion content={prompt.text} attachmentNames={prompt.attachment ? [prompt.attachment] : []} />
        <ChatReplyMeta
          agent="Everon Cloud" icon={<EveronMark />} model="示例模型"
          status={running ? "执行中" : state === "partial" ? "已完成" : chatStates[state]}
          tone={running ? "active" : waiting ? "warning" : state === "failed" ? "danger" : "muted"}
        />
        <ChatActivityGroup key={prompt.id + state} steps={steps}>
          <ChatActivityList>
            {steps.map(step => (
              <li key={step.name} className={styles.step} data-state={step.state}>
                {step.name}
                <span>{step.state === "pending" ? "等待审批" : activityStateLabels[step.state]}</span>
              </li>
            ))}
          </ChatActivityList>
        </ChatActivityGroup>
        <ReplyBody content={answer} status={running ? "generating" : "completed"} allowLinks={false} />
        {state === "processing" && <ReplyProgress />}
        {running ? (
          <Button variant="outline" size="sm" onClick={() => finish("completed")}>
            <Check aria-hidden />完成示例
          </Button>
        ) : !waiting && <CopyReply content={answer} />}
      </MessageColumn>
      {waiting ? (
        <div className={styles.approval}>
          <strong><ShieldQuestion aria-hidden />允许运行布局检查？</strong>
          <p>仅在预览中切换状态，不执行命令。</p>
          <Button variant="outline" onClick={() => finish("stopped")}>拒绝</Button>
          <Button onClick={() => change("running")}>允许本次</Button>
        </div>
      ) : (
        <form onSubmit={event => { event.preventDefault(); send(); }}>
          <ChatQueue
            items={queue.map(item => ({ ...item, detail: item.attachment }))}
            cancel={id => setQueue(items => items.filter(item => item.id !== id))}
          />
          <ChatInput
            canSend={ready}
            sending={running && !ready}
            canStop={running}
            onStop={() => finish("stopped")}
            submitLabel={running ? "加入队列" : "发送"}
            controls={
              <>
                <IconButton
                  type="button" aria-label="添加示例附件" aria-pressed={attached}
                  onClick={() => attach(!attached)}
                >
                  <Paperclip aria-hidden />
                </IconButton>
                <span className={styles.mode}>示例模型</span>
              </>
            }
          >
            {attached && (
              <Button type="button" variant="outline" size="xs" className={styles.attachment}
                aria-label="移除示例附件" onClick={() => attach(false)}>
                {sampleFile}<X aria-hidden />
              </Button>
            )}
            <ChatTextArea
              ref={field} aria-label="示例消息" value={draft}
              placeholder={running ? "输入消息，按 Enter 排队发送" : "试写消息，Shift + Enter 换行"}
              onChange={event => edit(event.currentTarget.value)} onSend={send}
            />
          </ChatInput>
        </form>
      )}
    </div>
  );
}
