import { useId, useState, useRef, useLayoutEffect, useEffect, useEffectEvent } from "react";
import { ArrowUp, Check, ChevronRight, FilePenLine, Plus, Sparkles, X } from "lucide-react";
import type { AutomationProposal } from "@best/contracts";
import { Button, IconButton } from "@best/ui/button";
import { Dialog } from "@best/ui/dialog";
import { ChatInput, ChatTextArea } from "../../chat/_components/chat-input";
import { ChatQuestion } from "../../chat/_components/message-view";
import { ManagementNotice, ManagementRow, ManagementSelect } from "../management";
import { ToolPanel, ToolTabs, ToolTabButton, ToolToolbar } from "../tool-panel";
import {
  actions,
  copySpec,
  dateTime,
  kinds,
  schedule,
  storage,
  useBoard,
} from "./model";
import css from "./automation.module.css";

type Entry = { ask: string; proposal?: AutomationProposal; error?: string; stopped?: boolean };
export type AssistantRequest = {
  instruction?: string;
  draft?: AutomationProposal;
  focus: boolean;
};
export function Assistant({ start, visible, floating, close }: {
  start: AssistantRequest;
  visible: boolean;
  floating: boolean;
  close(): void;
}) {
  const { api, data, modal, page, go } = useBoard();
  const [text, setText] = useState(start.instruction ?? "");
  const [draft, setDraft] = useState(start.draft);
  const [history, setHistory] = useState<Entry[]>([]);
  const [pending, setPending] = useState("");
  const [overview, setOverview] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const started = useRef(false);
  const active = useRef<AbortController | null>(null);
  const panelId = useId();
  useEffect(() => () => active.current?.abort(), []);
  const id = draft?.subscriptionId;
  const current = id ? data.subscriptions.find((s) => s.id === id) : undefined;
  const selected =
    page.page === "subscription" ? data.subscriptions.find((s) => s.id === page.id) : undefined;
  const ordered = data.subscriptions
    .filter((s) => s.enabled && s.nextRunAt)
    .sort((a, b) => Date.parse(a.nextRunAt!) - Date.parse(b.nextRunAt!));
  useLayoutEffect(() => {
    if (start.focus || start.instruction) input.current?.focus();
  }, [start]);
  useLayoutEffect(() => {
    const el = list.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [history, pending, visible, floating, overview]);
  // The user already pressed Send in chat. Generate one editable proposal
  // after mount, allowing Strict Mode to dispose its first effect first.
  const begin = useEffectEvent(() => {
    if (started.current || !start.instruction?.trim() || text !== start.instruction) return;
    started.current = true;
    void submit();
  });
  useEffect(() => {
    if (!start.instruction?.trim()) return;
    const timer = window.setTimeout(begin, 0);
    return () => window.clearTimeout(timer);
  }, [start.instruction]);
  async function submit() {
    const message = text.trim();
    if (!message || pending || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(message);
    setText("");
    try {
      const proposal = await api.propose(message, id, draft?.spec, controller.signal);
      setDraft(proposal);
      setHistory((prev) => [...prev, { ask: message, proposal }]);
    } catch (cause) {
      setHistory((prev) => [
        ...prev,
        {
          ask: message,
          stopped: controller.signal.aborted,
          error: cause instanceof Error ? cause.message : "暂时无法生成草稿，请重试",
        },
      ]);
    } finally {
      active.current = null;
      setPending("");
    }
  }
  function select(id: string) {
    const s = data.subscriptions.find((s) => s.id === id);
    setHistory([]);
    setDraft(s ? { spec: copySpec(s), subscriptionId: s.id, version: s.version } : undefined);
    setText("");
    input.current?.focus();
  }
  function edit(proposal: AutomationProposal) {
    modal({ type: "editor", proposal });
  }
  const examples = id
    ? ["改成工作日上午九点推送", "只在异常时加到待办", "改为每周五生成本周总结"]
    : ["每天 8:30 讲透一个思维模型", "每周一整理本周知识复习清单"];
  if (!visible) return null;

  const panel = (
    <>
      <ToolToolbar
        actions={!floating && <IconButton aria-label="收起右侧栏" title="收起右侧栏" onClick={close}><X aria-hidden /></IconButton>}
      >
        <ToolTabs label="订阅助手视图">
          <ToolTabButton selected={!overview} aria-controls={!overview ? panelId : undefined}
            onClick={() => setOverview(false)}>
            <Sparkles aria-hidden />AI 对话
          </ToolTabButton>
          <ToolTabButton selected={overview} aria-controls={overview ? panelId : undefined}
            onClick={() => setOverview(true)}>推送计划</ToolTabButton>
        </ToolTabs>
      </ToolToolbar>
      {overview ? (
        <ToolPanel id={panelId} label="推送计划" className={css.plan}>
          <h3>即将执行</h3>
          {ordered.map(s => (
            <ManagementRow
              key={s.id} title={s.name}
              description={dateTime(s.nextRunAt!) + " · " + (s.executor === "desktop" ? "本机" : "云端")}
              trigger={{ onClick: () => go({ page: "subscription", id: s.id }) }}
              actions={<ChevronRight aria-hidden />}
            />
          ))}
          {!ordered.length && <p className={css.meta}>暂无已开启的订阅。</p>}
          <Button variant="outline" onClick={() => modal({ type: "new" })}>
            <Plus aria-hidden />新建订阅
          </Button>
        </ToolPanel>
      ) : (
        <ToolPanel id={panelId} label="AI 对话" className={css.conversation}>
          <div className={css.feed} ref={list} aria-live="polite">
            <p>{draft
              ? "说说你希望调整哪些内容。我会在这份草稿上继续修改。"
              : "告诉我你希望在什么时候收到什么内容。也可以先选一个订阅，再告诉我怎么调整。"}</p>
            {draft && !history.length && (
              <Button variant="outline" className={css.proposal} onClick={() => edit(draft)}>
                <strong>{draft.spec.name}</strong>
                <span className={css.meta}>{schedule(draft.spec)}</span>
                <span className={css.snippet}>{draft.spec.prompt}</span>
                <span className={css.open}>查看配置 <ChevronRight aria-hidden /></span>
              </Button>
            )}
            {history.map((entry, i) => (
              <div key={i} className={css.exchange}>
                <ChatQuestion content={entry.ask} />
                {entry.error ? (
                  <ManagementNotice tone={entry.stopped ? "neutral" : "danger"}
                    actions={
                      <Button variant="outline" disabled={!!pending} onClick={() => {
                        setText(entry.ask);
                        input.current?.focus();
                      }}>重新编辑</Button>
                    }>
                    {entry.error}
                  </ManagementNotice>
                ) : entry.proposal && <Proposal proposal={entry.proposal} choose={edit} />}
              </div>
            ))}
            {pending && (
              <div className={css.exchange}>
                <ChatQuestion content={pending} />
                <ManagementNotice tone="progress">正在整理订阅草稿…</ManagementNotice>
              </div>
            )}
          </div>
          <form className={css.assistComposer} onSubmit={event => {
            event.preventDefault();
            void submit();
          }}>
            {!history.length && !pending && !text && (
              <div className={css.examples}>
                {selected && selected.id !== id && (
                  <Button variant="ghost" type="button" onClick={() => select(selected.id)}>
                    <FilePenLine aria-hidden />修改当前订阅
                  </Button>
                )}
                {examples.map(q => (
                  <Button key={q} variant="ghost" type="button" onClick={() => {
                    setText(q);
                    input.current?.focus();
                  }}>
                    {q}<ArrowUp aria-hidden />
                  </Button>
                ))}
              </div>
            )}
            <ChatInput
              sending={!!pending}
              canStop={!!pending}
              canSend={!!text.trim() && !pending}
              onStop={() => active.current?.abort()}
              submitLabel="发送订阅需求"
              controls={
                <>
                  <ManagementSelect
                    aria-label="选择要修改的订阅"
                    value={id ?? ""}
                    disabled={!!pending}
                    onChange={event => select(event.target.value)}
                  >
                    <option value="">{draft && !id ? "新订阅草稿" : "创建或自动识别"}</option>
                    {id && !current && <option value={id}>原订阅已删除</option>}
                    {data.subscriptions.map(s => (
                      <option value={s.id} key={s.id}>修改 · {s.name}</option>
                    ))}
                  </ManagementSelect>
                  {draft && <IconButton aria-label="重新开始" title="重新开始"
                    onClick={() => select("")} disabled={!!pending}><Plus aria-hidden /></IconButton>}
                </>
              }
            >
              <ChatTextArea
                ref={input}
                aria-label="订阅需求"
                maxLength={6000}
                value={text}
                readOnly={!!pending}
                onChange={event => setText(event.target.value)}
                placeholder={draft ? "例如，改成每周一推送…" : "描述要创建或修改的订阅…"}
                onSend={submit}
              />
            </ChatInput>
            <p>只生成草稿，确认保存后生效。</p>
          </form>
        </ToolPanel>
      )}
    </>
  );

  return floating ? (
    <Dialog title="订阅助手" size="drawer" onClose={close} dismissOnBackdrop
      closeLabel="收起右侧栏" className={css.assistantDrawer}>
      {panel}
    </Dialog>
  ) : (
    <aside className={css.assistant} aria-label="订阅助手"
      onKeyDown={event => {
        if (!event.defaultPrevented && event.key === "Escape" &&
            !event.nativeEvent.isComposing && event.keyCode !== 229 && event.target !== input.current) {
          event.preventDefault();
          close();
        }
      }}>
      {panel}
    </aside>
  );
}

function Proposal({
  proposal,
  choose,
}: {
  proposal: AutomationProposal;
  choose: (p: AutomationProposal) => void;
}) {
  const { data } = useBoard();
  const { spec: s, subscriptionId: id, version } = proposal;
  const target = id ? data.subscriptions.find((v) => v.id === id) : undefined;
  const stale = !!id && target?.version !== version;
  return (
    <div className={css.proposal}>
      <div className={css.meta}>
        {id ? "修改「" + (target?.name ?? "已删除的订阅") + "」" : "新增订阅"}
      </div>
      <strong>{s.name}</strong>
      <span className={css.meta}>
        {schedule(s)} · {kinds[s.kind].name}
      </span>
      <p>{s.prompt}</p>
      <div className={css.meta}>
        {s.executor === "desktop" ? "本机 Agent" : "Everon Cloud"} · {storage[s.storage]} ·{" "}
        {actions[s.action]}
      </div>
      {stale ? (
        <span className={css.meta}>
          <Check aria-hidden />
          草稿已保存或原订阅已变化
        </span>
      ) : (
        <Button type="button" onClick={() => choose(proposal)}>
          检查并保存 <ChevronRight aria-hidden />
        </Button>
      )}
    </div>
  );
}
