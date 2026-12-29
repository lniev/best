import { useState, useRef, useLayoutEffect, useEffect, useEffectEvent } from "react";
import { ArrowUp, Check, ChevronRight, FilePenLine, Plus, Sparkles, X } from "lucide-react";
import type { AutomationProposal } from "@best/contracts";
import {
  actions,
  copySpec,
  dateTime,
  IconButton,
  kinds,
  schedule,
  storage,
  useBoard,
} from "./model";
import css from "./automation.module.css";

type Entry = { ask: string; proposal?: AutomationProposal; error?: string };
export type AssistantRequest = {
  instruction?: string;
  draft?: AutomationProposal;
  focus: boolean;
};
export function Assistant({ start, close }: { start: AssistantRequest; close(): void }) {
  const { api, data, modal, page, go } = useBoard();
  const [text, setText] = useState(start.instruction ?? "");
  const [draft, setDraft] = useState(start.draft);
  const [history, setHistory] = useState<Entry[]>([]);
  const [pending, setPending] = useState("");
  const [overview, setOverview] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const started = useRef(false);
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
  }, [history, pending]);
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
    if (!message || pending) return;
    setPending(message);
    setText("");
    try {
      const proposal = await api.propose(message, id, draft?.spec);
      setDraft(proposal);
      setHistory((prev) => [...prev, { ask: message, proposal }]);
    } catch (cause) {
      setHistory((prev) => [
        ...prev,
        {
          ask: message,
          error: cause instanceof Error ? cause.message : "暂时无法生成草稿，请重试",
        },
      ]);
    } finally {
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
  return (
    <aside className={css.assistant} aria-label="订阅助手">
      <div className={css.sideHeader}>
        <button aria-pressed={!overview} onClick={() => setOverview(false)}>
          <Sparkles />
          AI 对话
        </button>
        <button aria-pressed={overview} onClick={() => setOverview(true)}>
          推送计划
        </button>
        <span className={css.spacer} />
        <IconButton label="收起右侧栏" Icon={X} onClick={close} />
      </div>
      {overview ? (
        <div className={css.sideBody}>
          <h3>即将执行</h3>
          {ordered.map((s) => (
            <button
              key={s.id}
              className={css.upcoming}
              onClick={() => go({ page: "subscription", id: s.id })}
            >
              <span className={css.grow}>
                <b className={css.cut}>{s.name}</b>
                <span className={css.meta}>
                  {dateTime(s.nextRunAt!)} · {s.executor === "desktop" ? "本机" : "云端"}
                </span>
              </span>
              <ChevronRight />
            </button>
          ))}
          {!ordered.length && <p className={css.meta}>暂无已开启的订阅。</p>}
          <button className={css.small} onClick={() => modal({ type: "new" })}>
            <Plus />
            新建订阅
          </button>
        </div>
      ) : (
        <>
          <div className={css.sideBody} ref={list} aria-live="polite">
            <div className={css.bot}>
              <Sparkles size={16} />
              订阅助手
            </div>
            <p>
              {draft
                ? "说说你希望调整哪些内容。我会在这份草稿上继续修改。"
                : "告诉我你希望在什么时候收到什么内容。也可以先选一个订阅，再告诉我怎么调整。"}
            </p>
            {!!draft && history.length === 0 && (
              <button className={css.proposal} onClick={() => edit(draft)}>
                <strong>{draft.spec.name}</strong>
                <span className={css.meta}>{schedule(draft.spec)}</span>
                <span className={css.truncate}>{draft.spec.prompt}</span>
                <span className={css.link}>
                  查看配置 <ChevronRight />
                </span>
              </button>
            )}
            {history.map((h, i) => (
              <div key={i} className={css.exchange}>
                <p className={css.mine}>{h.ask}</p>
                {h.error ? (
                  <>
                    <p role="alert" className={css.error}>
                      {h.error}
                    </p>
                    <button className={css.link} onClick={() => setText(h.ask)}>
                      重新编辑
                    </button>
                  </>
                ) : (
                  h.proposal && <Proposal proposal={h.proposal} choose={edit} />
                )}
              </div>
            ))}
            {pending && (
              <div className={css.exchange}>
                <p className={css.mine}>{pending}</p>
                <p className={css.meta}>正在整理订阅草稿…</p>
              </div>
            )}
          </div>
          <div className={css.assistComposer}>
            {!history.length && !pending && !text && (
              <div className={css.examples}>
                {selected && selected.id !== id && (
                  <button onClick={() => select(selected.id)}>
                    <FilePenLine />
                    修改当前订阅
                  </button>
                )}
                {examples.map((q) => (
                  <button
                    key={q}
                    onClick={() => {
                      setText(q);
                      input.current?.focus();
                    }}
                  >
                    {q}
                    <ArrowUp />
                  </button>
                ))}
              </div>
            )}
            <div className={css.ask}>
              <textarea
                ref={input}
                aria-label="订阅需求"
                maxLength={6000}
                value={text}
                disabled={!!pending}
                rows={3}
                onChange={(e) => setText(e.target.value)}
                placeholder={draft ? "例如，改成每周一推送…" : "描述要创建或修改的订阅…"}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void submit();
                  }
                }}
              />
              <div className={css.row}>
                <select
                  aria-label="选择要修改的订阅"
                  value={id ?? ""}
                  disabled={!!pending}
                  onChange={(e) => select(e.target.value)}
                >
                  <option value="">{draft && !id ? "新订阅草稿" : "创建或自动识别"}</option>
                  {id && !current && <option value={id}>原订阅已删除</option>}
                  {data.subscriptions.map((s) => (
                    <option value={s.id} key={s.id}>
                      修改 · {s.name}
                    </option>
                  ))}
                </select>
                <span className={css.spacer} />
                {draft && (
                  <IconButton
                    label="重新开始"
                    Icon={Plus}
                    onClick={() => select("")}
                    disabled={!!pending}
                  />
                )}
                <button
                  className={css.send}
                  onClick={() => void submit()}
                  disabled={!text.trim() || !!pending}
                  title="发送"
                  aria-label="发送订阅需求"
                >
                  <ArrowUp />
                </button>
              </div>
            </div>
            <p>只生成草稿，确认保存后生效。</p>
          </div>
        </>
      )}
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
        {s.executor === "desktop" ? "本机 Agent" : "Best Cloud"} · {storage[s.storage]} ·{" "}
        {actions[s.action]}
      </div>
      {stale ? (
        <span className={css.meta}>
          <Check />
          草稿已保存或原订阅已变化
        </span>
      ) : (
        <button className={css.primary} onClick={() => choose(proposal)}>
          检查并保存 <ChevronRight />
        </button>
      )}
    </div>
  );
}
