import { ArrowRight, CirclePlus, Sparkles, X } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  automationMcpSchema,
  automationSpecSchema,
  type AutomationProposal,
  type AutomationSpec,
  type ActionItem,
} from "@best/contracts";
import {
  actions,
  blank,
  days,
  dayTime,
  IconButton,
  kinds,
  storage,
  SymbolBox,
  useBoard,
  zone,
  type Modal,
  type Kind,
} from "./model";
import css from "./automation.module.css";
import { McpSource } from "./mcp-source";

function Dialog({ children, title }: { children: ReactNode; title: string }) {
  const { api, modal } = useBoard();
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useLayoutEffect(() => {
    const element = ref.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return (
    <dialog
      className={css.dialog}
      ref={ref}
      aria-labelledby={heading}
      onCancel={(event) => {
        event.preventDefault();
        if (!api.busy) modal(null);
      }}
    >
      <header className={css.spread}>
        <h2 id={heading}>{title}</h2>
        <IconButton label="关闭" Icon={X} disabled={api.busy} onClick={() => modal(null)} />
      </header>
      {api.error && (
        <p className={css.error} role="alert">
          {api.error}
        </p>
      )}
      {children}
    </dialog>
  );
}
function Footer({
  label,
  danger = false,
  children,
}: {
  label: string;
  danger?: boolean;
  children?: ReactNode;
}) {
  const { api, modal } = useBoard();
  return (
    <footer className={css.tools}>
      {children}
      <span className={css.spacer} />
      <button
        type="button"
        className={css.small}
        disabled={api.busy}
        onClick={() => modal(null)}
      >
        取消
      </button>
      <button type="submit" className={danger ? css.danger : css.primary} disabled={api.busy}>
        {label}
      </button>
    </footer>
  );
}

export function Templates({ limit }: { limit?: number }) {
  const { data, modal } = useBoard();
  return (
    <div className={css.templates}>
      {data.templates.slice(0, limit).map((template) => (
        <button
          key={template.kind}
          type="button"
          className={css.template}
          onClick={() =>
            modal({ type: "editor", proposal: { spec: { ...template, timezone: zone() } } })
          }
        >
          <SymbolBox kind={template.kind} />
          <span>
            <strong>{template.name}</strong>
            <span className={css.truncate}>{template.prompt}</span>
          </span>
        </button>
      ))}
    </div>
  );
}
function NewSubscription() {
  const { modal, ask } = useBoard();
  return (
    <Dialog title="新建订阅">
      <div className={css.body}>
        <button className={css.aiStart} onClick={() => ask()}>
          <Sparkles />
          告诉 AI 你想订阅什么
          <span className={css.spacer} />
          <ArrowRight />
        </button>
        <h3>从模板开始</h3>
        <Templates />
        <button
          type="button"
          className={css.small}
          onClick={() => modal({ type: "editor", proposal: { spec: blank() } })}
        >
          <CirclePlus />
          空白订阅
        </button>
      </div>
    </Dialog>
  );
}
function TaskEditor({ item }: { item?: ActionItem }) {
  const { send, modal } = useBoard();
  const [requestId] = useState(() => crypto.randomUUID());
  const [error, setError] = useState("");
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const raw = String(form.get("dueAt") || "");
    const draft = {
      title: String(form.get("title") || "").trim(),
      detail: String(form.get("detail") || "").trim(),
      dueAt: raw ? new Date(raw).toISOString() : null,
    };
    if (!draft.title) {
      setError("请填写待办名称");
      return;
    }
    const ok = await send(
      item
        ? { op: "editItem", id: item.id, version: item.version, item: draft }
        : { op: "addItem", requestId, item: draft },
      item ? "已更新待办" : "已添加待办",
    );
    if (ok) modal(null);
  }
  return (
    <Dialog title={item ? "编辑待办" : "新建待办"}>
      <form onSubmit={save}>
        <div className={css.body}>
          <label>
            待办名称
            <input
              name="title"
              placeholder="例如，核对今天的经营日报"
              maxLength={160}
              required
              defaultValue={item?.title}
            />
          </label>
          <label>
            说明
            <textarea rows={4} name="detail" maxLength={2000} defaultValue={item?.detail} />
          </label>
          <label>
            截止时间
            <input
              type="datetime-local"
              name="dueAt"
              defaultValue={item?.dueAt ? dayTime(item.dueAt) : ""}
            />
          </label>
          {error && (
            <p className={css.error} role="alert">
              {error}
            </p>
          )}
        </div>
        <Footer label={item ? "保存修改" : "添加待办"} />
      </form>
    </Dialog>
  );
}
type Named = { id: string; name: string };
function Options({ selected, options }: { selected?: string; options: Named[] }) {
  return (
    <>
      {selected && !options.some((opt) => opt.id === selected) && (
        <option value={selected}>原选项不可用</option>
      )}
      {options.map((opt) => (
        <option value={opt.id} key={opt.id}>
          {opt.name}
        </option>
      ))}
    </>
  );
}

function SubscriptionEditor({ proposal }: { proposal: AutomationProposal }) {
  const { data, api, send, modal, ask, go } = useBoard();
  const [spec, setSpec] = useState(proposal.spec);
  const [requestId] = useState(() => crypto.randomUUID());
  const [error, setError] = useState("");
  const edit = proposal.subscriptionId;
  const current = edit ? data.subscriptions.find((s) => s.id === edit) : null;
  const local = spec.executor === "desktop";
  const device = api.desktop;
  const remote = local && !!edit && device?.deviceId !== spec.deviceId;
  const patch = (change: Partial<AutomationSpec>) => {
    setSpec((v) => ({ ...v, ...change }));
    setError("");
  };
  const binding = () => {
    if (!local) return;
    if (remote) return;
    if (!device || device.deviceId !== spec.deviceId) return "请在运行任务的桌面端选择本机项目";
    if (!device.projects.some((p) => p.id === spec.projectId)) return "请选择已授权的本机项目";
    if (!device.agents.some((a) => a.id === spec.agentId)) return "请选择可用的 Agent";
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (edit && (!current || proposal.version !== current.version)) {
      setError("订阅已变化，请关闭后重新打开。");
      return;
    }
    const reason = binding();
    if (reason) {
      setError(reason);
      return;
    }
    const mcp = spec.mcp && { ...spec.mcp, args: spec.mcp.args.trim() || "{}" };
    if (mcp && !automationMcpSchema.safeParse(mcp).success) {
      setError("请检查 MCP 工具及固定参数，参数须为无凭证的 JSON 对象。");
      return;
    }
    const parsed = automationSpecSchema.safeParse({ ...spec, mcp });
    if (!parsed.success) {
      setError("请检查订阅名称、任务内容、推送时间、时区和执行方式。");
      return;
    }
    const ok = await send(
      edit
        ? { op: "update", id: edit, version: proposal.version!, spec: parsed.data }
        : { op: "create", requestId, spec: parsed.data },
      edit ? "已保存，下一期生效" : "订阅已创建",
    );
    if (ok) {
      modal(null);
      if (!edit) go({ page: "subscriptions" });
    }
  };
  const pickExecutor = (executor: AutomationSpec["executor"]) => {
    if (executor === "desktop" && device) {
      patch({
        executor,
        deviceId: device.deviceId,
        agentId: device.agents[0]?.id,
        projectId: device.projects[0]?.id,
        storage: "none",
        modelId: undefined,
        skillId: undefined,
        fileIds: undefined,
        mcp: undefined,
      });
    } else if (executor === "cloud") {
      patch({
        executor,
        deviceId: undefined,
        agentId: undefined,
        projectId: undefined,
        storage: "none",
      });
    }
  };
  const files = spec.fileIds ?? [];
  const addFile = (id: string) => {
    if (id && !files.includes(id) && files.length < 5) patch({ fileIds: [...files, id] });
  };
  return (
    <Dialog title={edit ? "编辑订阅" : "创建订阅"}>
      <form onSubmit={submit}>
        <div className={css.body}>
          <div className={css.two}>
            <label>
              订阅名称
              <input
                required
                name="name"
                maxLength={80}
                placeholder="例如，每日认知拓展"
                value={spec.name}
                onChange={(e) => patch({ name: e.target.value })}
              />
            </label>
            <label>
              内容类型
              <select
                value={spec.kind}
                onChange={(e) => patch({ kind: e.target.value as Kind })}
              >
                {(Object.keys(kinds) as Kind[]).map((k) => (
                  <option key={k} value={k}>
                    {kinds[k].name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label>
            任务内容
            <textarea
              name="prompt"
              required
              maxLength={6000}
              placeholder="希望 AI 做什么，如何判断结果？"
              value={spec.prompt}
              onChange={(e) => patch({ prompt: e.target.value })}
              rows={4}
            />
          </label>
          <div className={css.two}>
            <label>
              执行频率
              <select
                value={spec.cycle}
                onChange={(e) => patch({ cycle: e.target.value as AutomationSpec["cycle"] })}
              >
                <option value="daily">每天</option>
                <option value="weekdays">工作日（周一至周五）</option>
                <option value="weekly">每周</option>
              </select>
            </label>
            <label>
              推送时间
              <input
                type="time"
                required
                name="time"
                value={spec.time}
                onChange={(e) => patch({ time: e.target.value })}
              />
            </label>
            {spec.cycle === "weekly" && (
              <label>
                星期
                <select
                  value={spec.weekday}
                  onChange={(e) => patch({ weekday: Number(e.target.value) })}
                >
                  {days.map((name, i) => (
                    <option key={i} value={i + 1}>
                      星期{name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              时区
              <input
                list="automation-zones"
                value={spec.timezone}
                required
                onChange={(e) => patch({ timezone: e.target.value })}
              />
              <datalist id="automation-zones">
                {["UTC", ...Intl.supportedValuesOf("timeZone")].map((k) => (
                  <option key={k} value={k} />
                ))}
              </datalist>
            </label>
            <label>
              执行方式
              <select
                value={spec.executor}
                onChange={(e) => pickExecutor(e.target.value as AutomationSpec["executor"])}
              >
                <option value="cloud">Best Cloud</option>
                <option value="desktop" disabled={!device && !local}>
                  {remote
                    ? "已绑定的桌面设备"
                    : device
                      ? "本机 Agent"
                      : "本机 Agent（请在桌面端设置）"}
                </option>
              </select>
            </label>
            {local && !remote && (
              <>
                <label>
                  本机项目
                  <select
                    value={spec.projectId ?? ""}
                    required
                    onChange={(e) =>
                      patch({ projectId: e.target.value, deviceId: device?.deviceId })
                    }
                  >
                    <option value="">选择已授权的项目</option>
                    <Options selected={spec.projectId} options={device?.projects ?? []} />
                  </select>
                </label>
                <label>
                  执行 Agent
                  <select
                    value={spec.agentId ?? ""}
                    required
                    onChange={(e) =>
                      patch({ agentId: e.target.value, deviceId: device?.deviceId })
                    }
                  >
                    <option value="">选择 Agent</option>
                    <Options selected={spec.agentId} options={device?.agents ?? []} />
                  </select>
                </label>
              </>
            )}
            {!local && (
              <>
                <label>
                  模型
                  <select
                    value={spec.modelId ?? ""}
                    onChange={(e) => patch({ modelId: e.target.value || undefined })}
                  >
                    <option value="">默认模型</option>
                    <Options selected={spec.modelId} options={api.models} />
                  </select>
                </label>
                <label>
                  技能
                  <select
                    value={spec.skillId ?? ""}
                    onChange={(e) => patch({ skillId: e.target.value || undefined })}
                  >
                    <option value="">不指定技能</option>
                    <Options selected={spec.skillId} options={api.skills} />
                  </select>
                </label>
              </>
            )}
          </div>
          {local ? (
            <p className={css.notice}>
              {remote
                ? "此订阅绑定其他设备。修改后需在原设备上重新保存授权。"
                : "保存时授权此设备在所选项目中按计划只读执行。请保持桌面端运行并登录。结果正文会同步到当前账号云端工作台，工具日志留在本机。"}
            </p>
          ) : spec.kind !== "learn" && spec.kind !== "review" ? (
            <p className={css.notice}>
              请填写实际数据、引用云端文件，或选择已启用的 MCP
              搜索工具。仅提供网址无法获取网页内容。
            </p>
          ) : null}
          <label>
            数据来源与要求
            <textarea
              value={spec.sources ?? ""}
              rows={2}
              maxLength={2000}
              onChange={(e) => patch({ sources: e.target.value || undefined })}
              placeholder="补充参考资料或关注指标，请勿粘贴密码和密钥"
            />
          </label>
          {local && (spec.kind === "learn" || spec.kind === "review") && (
            <p className={css.meta}>
              单独一行输入 @知识地图 可引用个人知识点，复习时优先选到期内容。
            </p>
          )}
          {!local && spec.kind === "learn" && !spec.mcp && (
            <p className={css.meta}>
              第一行单独填写 @知识地图，桌面端会按掌握情况更新下一行的学习起点。仅向云端同步讲解难度和通用主题，不含评分、路径和源码。离线时沿用上次提示。
            </p>
          )}
          {!local && (
            <>
              <McpSource value={spec.mcp} change={(mcp) => patch({ mcp })} disabled={api.busy} />
              <label>
                引用云端文件
                <select
                  disabled={files.length >= 5}
                  value=""
                  onChange={(e) => addFile(e.target.value)}
                >
                  <option value="">选择文件（最多 5 份）</option>
                  <Options options={api.files.filter((f) => !files.includes(f.id))} />
                </select>
              </label>
              {files.length > 0 && (
                <div className={css.tools}>
                  {files.map((id) => (
                    <button
                      key={id}
                      type="button"
                      title="移除文件"
                      className={css.small}
                      onClick={() => patch({ fileIds: files.filter((f) => f !== id) })}
                    >
                      <span className={css.cut}>
                        {api.files.find((f) => f.id === id)?.name ?? "文件已不可用"}
                      </span>
                      <X size={14} />
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
          <div className={css.two}>
            <label>
              资料归档
              <select
                value={spec.storage}
                onChange={(e) => patch({ storage: e.target.value as AutomationSpec["storage"] })}
              >
                {(
                  (local
                    ? ["none", "local", "project"]
                    : ["none", "cloud"]) as AutomationSpec["storage"][]
                ).map((key) => (
                  <option value={key} key={key}>
                    {storage[key]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              待办规则
              <select
                value={spec.action}
                onChange={(e) => patch({ action: e.target.value as AutomationSpec["action"] })}
              >
                {(Object.keys(actions) as AutomationSpec["action"][]).map((key) => (
                  <option key={key} value={key}>
                    {actions[key]}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label className={css.check}>
            <input
              type="checkbox"
              checked={spec.catchUp}
              onChange={(e) => patch({ catchUp: e.target.checked })}
            />
            错过执行时间后补跑
          </label>
          {error && (
            <p className={css.error} role="alert">
              {error}
            </p>
          )}
        </div>
        <Footer label={edit ? "保存设置" : "创建订阅"}>
          <button
            className={css.link}
            disabled={api.busy}
            type="button"
            onClick={() => {
              if (!automationSpecSchema.safeParse(spec).success) {
                setError("请先填写完整的订阅信息，或通过新建订阅向 AI 描述需求。");
                return;
              }
              ask("", { ...proposal, spec });
            }}
          >
            <Sparkles />让 AI 调整
          </button>
        </Footer>
      </form>
    </Dialog>
  );
}

export function Dialogs({ state }: { state: Modal }) {
  const { send, modal, go, page } = useBoard();
  if (state.type === "new") return <NewSubscription />;
  if (state.type === "editor") return <SubscriptionEditor proposal={state.proposal} />;
  if (state.type === "item") return <TaskEditor item={state.item} />;
  const sub = state.type === "removeSub";
  const target = sub ? state.subscription : state.item;
  async function remove(e: FormEvent) {
    e.preventDefault();

    const ok = await send(
      { op: sub ? "delete" : "deleteItem", id: target.id, version: target.version },
      sub ? "订阅已删除" : "待办已删除",
    );
    if (ok) {
      modal(null);
      if (sub && page.page === "subscription") go({ page: "subscriptions" });
    }
  }
  return (
    <Dialog title={sub ? "删除订阅？" : "删除待办？"}>
      <form onSubmit={remove}>
        <div className={css.body}>
          <p>
            {sub
              ? "「" + state.subscription.name + "」将停止推送，已有记录和归档资料会保留。"
              : "「" + state.item.title + "」将从待办中删除。相关订阅和执行记录会保留。"}
          </p>
        </div>
        <Footer label="确认删除" danger />
      </form>
    </Dialog>
  );
}
