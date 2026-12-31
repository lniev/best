import { ArrowRight, CirclePlus, Sparkles, X } from "lucide-react";
import {
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type FormEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { Button } from "@best/ui/button";
import { Dialog } from "@best/ui/dialog";
import { Input } from "@best/ui/input";
import { Textarea } from "@best/ui/textarea";
import {
  automationSpecSchema,
  type AutomationProposal,
  type AutomationSpec,
  type ActionItem,
} from "@best/contracts";
import { ManagementNotice, ManagementRow, ManagementSelect, ManagementSwitch } from "../management";
import {
  actions,
  blank,
  days,
  dayTime,
  kinds,
  storage,
  SymbolBox,
  useBoard,
  zone,
  type Modal,
  type Kind,
} from "./model";
import css from "./forms.module.css";
import { McpSource } from "./mcp-source";

type Issue = { message: string; name?: string };

function useFormIssue() {
  const formId = useId();
  const ref = useRef<HTMLFormElement>(null);
  const issueId = useId();
  const [issue, setIssue] = useState<Issue>();

  // The first invalid control may be in the collapsed MCP section.
  useLayoutEffect(() => {
    if (!issue?.name) return;
    const input = ref.current?.elements.namedItem(issue.name);
    if (!(input instanceof HTMLElement)) return;
    const details = input.closest("details");
    if (details) details.open = true;
    input.focus();
  }, [issue]);

  function field(name: string) {
    const invalid = issue?.name === name;
    return {
      name,
      "aria-invalid": invalid || undefined,
      "aria-describedby": invalid ? issueId : undefined,
    };
  }
  return { ref, formId, issueId, issue, setIssue, field };
}

function Editor({
  title,
  label,
  form,
  initialFocus,
  submit,
  drawer,
  extra,
  children,
}: {
  title: string;
  label: string;
  form: ReturnType<typeof useFormIssue>;
  initialFocus: RefObject<HTMLInputElement | null>;
  submit(event: FormEvent<HTMLFormElement>): void;
  drawer?: boolean;
  extra?: ReactNode;
  children: ReactNode;
}) {
  const { api, modal } = useBoard();
  const error = form.issue?.message || api.error;
  return (
    <Dialog
      title={title}
      className={css.dialog}
      size={drawer ? "drawer" : "default"}
      busy={api.busy}
      onClose={() => modal(null)}
      initialFocus={initialFocus}
      footer={
        <>
          {error && (
            <ManagementNotice id={form.issueId} tone="danger">
              {error}
            </ManagementNotice>
          )}
          {extra}
          <div className={css.actions}>
            <Button type="button" variant="outline" disabled={api.busy} onClick={() => modal(null)}>
              取消
            </Button>
            <Button type="submit" form={form.formId} loading={api.busy}>
              {label}
            </Button>
          </div>
        </>
      }
    >
      <form ref={form.ref} id={form.formId} noValidate onSubmit={submit}>
        <fieldset disabled={api.busy} className={css.fields}>
          {children}
        </fieldset>
      </form>
    </Dialog>
  );
}

export function TemplateList({
  templates,
  disabled,
  onSelect,
}: {
  templates: readonly AutomationSpec[];
  disabled?: boolean;
  onSelect(spec: AutomationSpec): void;
}) {
  if (!templates.length) return <ManagementNotice>暂无可用模板</ManagementNotice>;
  return (
    <div role="group" aria-label="订阅模板">
      {templates.map((template) => (
        <ManagementRow
          key={template.kind + ":" + template.name}
          icon={<SymbolBox plain kind={template.kind} />}
          title={template.name}
          description={<span className={css.excerpt}>{template.prompt}</span>}
          trigger={{
            "aria-label": template.name,
            "aria-haspopup": "dialog",
            disabled,
            onClick: () => onSelect({ ...template, timezone: zone() }),
          }}
        />
      ))}
    </div>
  );
}

export function Templates({ limit }: { limit?: number }) {
  const { data, api, modal } = useBoard();
  return (
    <TemplateList
      templates={data.templates.slice(0, limit)}
      disabled={api.busy}
      onSelect={(spec) => modal({ type: "editor", proposal: { spec } })}
    />
  );
}

function NewSubscription() {
  const { api, modal, ask } = useBoard();
  const first = useRef<HTMLButtonElement>(null);
  return (
    <Dialog
      title="新建订阅"
      size="lg"
      onClose={() => modal(null)}
      initialFocus={first}
      footer={
        <Button
          type="button"
          variant="outline"
          disabled={api.busy}
          onClick={() => modal({ type: "editor", proposal: { spec: blank() } })}
        >
          <CirclePlus aria-hidden />
          空白订阅
        </Button>
      }
    >
      <Button
        ref={first}
        variant="secondary"
        type="button"
        className={css.aiStart}
        disabled={api.busy}
        onClick={() => ask()}
      >
        <Sparkles aria-hidden />
        告诉 AI 你想订阅什么
        <ArrowRight aria-hidden />
      </Button>
      <h3 className={css.heading}>从模板开始</h3>
      <Templates />
    </Dialog>
  );
}

function TaskEditor({ item }: { item?: ActionItem }) {
  const { send, modal } = useBoard();
  const [requestId] = useState(() => crypto.randomUUID());
  const form = useFormIssue();
  const first = useRef<HTMLInputElement>(null);
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const title = String(data.get("title") ?? "").trim();
    if (!title) {
      form.setIssue({ name: "title", message: "请填写待办名称。" });
      return;
    }
    const raw = String(data.get("dueAt") ?? "");
    const date = raw ? new Date(raw) : null;
    if (!e.currentTarget.checkValidity() || (date && !Number.isFinite(date.getTime()))) {
      form.setIssue({ name: "dueAt", message: "请填写完整的截止时间，或留空。" });
      return;
    }
    const draft = {
      title,
      detail: String(data.get("detail") ?? "").trim(),
      dueAt: date?.toISOString() ?? null,
    };
    form.setIssue(undefined);
    const ok = await send(
      item
        ? { op: "editItem", id: item.id, version: item.version, item: draft }
        : { op: "addItem", requestId, item: draft },
      item ? "已更新待办" : "已添加待办",
    );
    if (ok) modal(null);
  }
  return (
    <Editor
      form={form}
      title={item ? "编辑待办" : "新建待办"}
      label={item ? "保存修改" : "添加待办"}
      initialFocus={first}
      submit={save}
    >
      <label>
        待办名称
        <Input
          {...form.field("title")}
          ref={first}
          placeholder="例如，核对今天的经营日报"
          maxLength={160}
          required
          defaultValue={item?.title}
          onChange={() => form.setIssue(undefined)}
        />
      </label>
      <label>
        说明
        <Textarea rows={4} name="detail" maxLength={2000} defaultValue={item?.detail} />
      </label>
      <label>
        截止时间
        <Input
          {...form.field("dueAt")}
          type="datetime-local"
          defaultValue={item?.dueAt ? dayTime(item.dueAt) : ""}
          onChange={() => form.setIssue(undefined)}
        />
      </label>
    </Editor>
  );
}

function Choice({ label, ...props }: ComponentProps<"select"> & { label: string }) {
  const id = useId();
  return (
    <div className={css.choice}>
      <label htmlFor={id}>{label}</label>
      <ManagementSelect id={id} {...props} />
    </div>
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

const subscriptionMessages: Partial<Record<keyof AutomationSpec, string>> = {
  name: "请填写订阅名称。",
  prompt: "请填写任务内容。",
  time: "请选择推送时间。",
  timezone: "请填写有效的时区，例如 Asia/Shanghai。",
  projectId: "请选择已授权的本机项目。",
  agentId: "请选择可用的 Agent。",
  mcp: "请检查 MCP 工具及固定参数，参数须为无凭证的 JSON 对象。",
};

function SubscriptionEditor({ proposal }: { proposal: AutomationProposal }) {
  const { data, api, send, modal, ask, go } = useBoard();
  const [spec, setSpec] = useState(proposal.spec);
  const [requestId] = useState(() => crypto.randomUUID());
  const form = useFormIssue();
  const first = useRef<HTMLInputElement>(null);
  const zones = useId();
  const zoneOptions = useMemo(
    () =>
      ["UTC", ...Intl.supportedValuesOf("timeZone")].map((value) => (
        <option key={value} value={value} />
      )),
    [],
  );
  const edit = proposal.subscriptionId;
  const current = edit ? data.subscriptions.find((s) => s.id === edit) : null;
  const local = spec.executor === "desktop";
  const device = api.desktop;
  const remote = local && !!edit && device?.deviceId !== spec.deviceId;
  const patch = (change: Partial<AutomationSpec>) => {
    setSpec((v) => ({ ...v, ...change }));
    form.setIssue(undefined);
  };
  const validate = () => {
    const mcp = spec.mcp && { ...spec.mcp, args: spec.mcp.args.trim() || "{}" };
    const parsed = automationSpecSchema.safeParse({ ...spec, mcp });
    if (!parsed.success) {
      const key = parsed.error.issues[0]?.path[0] as keyof AutomationSpec | undefined;
      const message = key && subscriptionMessages[key];
      form.setIssue(
        message && key ? { name: key, message } : { message: "请检查订阅信息和执行方式。" },
      );
      return;
    }
    return parsed.data;
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (edit && (!current || proposal.version !== current.version)) {
      form.setIssue({ message: "订阅已变化，请关闭后重新打开。" });
      return;
    }
    if (local && !remote) {
      if (!device || device.deviceId !== spec.deviceId) {
        form.setIssue({ name: "executor", message: "请在运行任务的桌面端选择本机项目。" });
        return;
      }
      if (!device.projects.some((p) => p.id === spec.projectId)) {
        form.setIssue({ name: "projectId", message: "请选择已授权的本机项目。" });
        return;
      }
      if (!device.agents.some((a) => a.id === spec.agentId)) {
        form.setIssue({ name: "agentId", message: "请选择可用的 Agent。" });
        return;
      }
    }
    const parsed = validate();
    if (!parsed) return;
    form.setIssue(undefined);
    const ok = await send(
      edit
        ? { op: "update", id: edit, version: proposal.version!, spec: parsed }
        : { op: "create", requestId, spec: parsed },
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
    <Editor
      drawer
      form={form}
      initialFocus={first}
      title={edit ? "编辑订阅" : "创建订阅"}
      label={edit ? "保存设置" : "创建订阅"}
      submit={submit}
      extra={
        <Button
          variant="ghost"
          disabled={api.busy}
          type="button"
          onClick={() => {
            const parsed = validate();
            if (parsed) ask("", { ...proposal, spec: parsed });
          }}
        >
          <Sparkles aria-hidden />让 AI 调整
        </Button>
      }
    >
      <div className={css.two}>
        <label>
          订阅名称
          <Input
            required
            {...form.field("name")}
            ref={first}
            maxLength={80}
            placeholder="例如，每日认知拓展"
            value={spec.name}
            onChange={(e) => patch({ name: e.target.value })}
          />
        </label>
        <Choice
          label="内容类型"
          {...form.field("kind")}
          value={spec.kind}
          onChange={(e) => patch({ kind: e.target.value as Kind })}
        >
          {(Object.keys(kinds) as Kind[]).map((k) => (
            <option key={k} value={k}>
              {kinds[k].name}
            </option>
          ))}
        </Choice>
      </div>
      <label>
        任务内容
        <Textarea
          {...form.field("prompt")}
          required
          maxLength={6000}
          placeholder="希望 AI 做什么，如何判断结果？"
          value={spec.prompt}
          onChange={(e) => patch({ prompt: e.target.value })}
          rows={4}
        />
      </label>
      <section className={css.section}>
        <h3 className={css.heading}>推送计划</h3>
        <div className={css.two}>
          <Choice
            label="执行频率"
            {...form.field("cycle")}
            value={spec.cycle}
            onChange={(e) => patch({ cycle: e.target.value as AutomationSpec["cycle"] })}
          >
            <option value="daily">每天</option>
            <option value="weekdays">工作日（周一至周五）</option>
            <option value="weekly">每周</option>
          </Choice>
          <label>
            推送时间
            <Input
              type="time"
              required
              {...form.field("time")}
              value={spec.time}
              onChange={(e) => patch({ time: e.target.value })}
            />
          </label>
          {spec.cycle === "weekly" && (
            <Choice
              label="星期"
              {...form.field("weekday")}
              value={spec.weekday}
              onChange={(e) => patch({ weekday: Number(e.target.value) })}
            >
              {days.map((name, i) => (
                <option key={i} value={i + 1}>
                  星期{name}
                </option>
              ))}
            </Choice>
          )}
          <label>
            时区
            <Input
              list={zones}
              {...form.field("timezone")}
              value={spec.timezone}
              required
              onChange={(e) => patch({ timezone: e.target.value })}
            />
            <datalist id={zones}>{zoneOptions}</datalist>
          </label>
        </div>
      </section>
      <section className={css.section}>
        <h3 className={css.heading}>执行与来源</h3>
        <div className={css.two}>
          <Choice
            label="执行方式"
            {...form.field("executor")}
            value={spec.executor}
            onChange={(e) => pickExecutor(e.target.value as AutomationSpec["executor"])}
          >
            <option value="cloud">Everon Cloud</option>
            <option value="desktop" disabled={!device && !local}>
              {remote ? "已绑定的桌面设备" : device ? "本机 Agent" : "本机 Agent（请在桌面端设置）"}
            </option>
          </Choice>
          {local && !remote && (
            <>
              <Choice
                label="本机项目"
                {...form.field("projectId")}
                value={spec.projectId ?? ""}
                required
                onChange={(e) => patch({ projectId: e.target.value, deviceId: device?.deviceId })}
              >
                <option value="">选择已授权的项目</option>
                <Options selected={spec.projectId} options={device?.projects ?? []} />
              </Choice>
              <Choice
                label="执行 Agent"
                {...form.field("agentId")}
                value={spec.agentId ?? ""}
                required
                onChange={(e) => patch({ agentId: e.target.value, deviceId: device?.deviceId })}
              >
                <option value="">选择 Agent</option>
                <Options selected={spec.agentId} options={device?.agents ?? []} />
              </Choice>
            </>
          )}
          {!local && (
            <>
              <Choice
                label="模型"
                {...form.field("modelId")}
                value={spec.modelId ?? ""}
                onChange={(e) => patch({ modelId: e.target.value || undefined })}
              >
                <option value="">默认模型</option>
                <Options selected={spec.modelId} options={api.models} />
              </Choice>
              <Choice
                label="技能"
                {...form.field("skillId")}
                value={spec.skillId ?? ""}
                onChange={(e) => patch({ skillId: e.target.value || undefined })}
              >
                <option value="">不指定技能</option>
                <Options selected={spec.skillId} options={api.skills} />
              </Choice>
            </>
          )}
        </div>
        {local ? (
          <ManagementNotice>
            {remote
              ? "此订阅绑定其他设备。修改后需在原设备上重新保存授权。"
              : "保存时授权此设备在所选项目中按计划只读执行。请保持桌面端运行并登录。结果正文会同步到当前账号云端工作台，工具日志留在本机。"}
          </ManagementNotice>
        ) : spec.kind !== "learn" && spec.kind !== "review" ? (
          <ManagementNotice>
            请填写实际数据、引用云端文件，或选择已启用的 MCP 搜索工具。仅提供网址无法获取网页内容。
          </ManagementNotice>
        ) : null}
        <label>
          数据来源与要求
          <Textarea
            {...form.field("sources")}
            value={spec.sources ?? ""}
            rows={2}
            maxLength={2000}
            onChange={(e) => patch({ sources: e.target.value || undefined })}
            placeholder="补充参考资料或关注指标，请勿粘贴密码和密钥"
          />
        </label>
        {local && (spec.kind === "learn" || spec.kind === "review") && (
          <p className={css.hint}>
            单独一行输入 @知识地图 可引用个人知识点，复习时优先选到期内容。
          </p>
        )}
        {!local && spec.kind === "learn" && !spec.mcp && (
          <p className={css.hint}>
            第一行单独填写
            @知识地图，桌面端会按掌握情况更新下一行的学习起点。仅向云端同步讲解难度和通用主题，不含评分、路径和源码。离线时沿用上次提示。
          </p>
        )}
        {!local && (
          <>
            <McpSource value={spec.mcp} change={(mcp) => patch({ mcp })} disabled={api.busy} />
            <Choice
              label="引用云端文件"
              disabled={files.length >= 5}
              value=""
              onChange={(e) => addFile(e.target.value)}
            >
              <option value="">选择文件（最多 5 份）</option>
              <Options options={api.files.filter((f) => !files.includes(f.id))} />
            </Choice>
            {files.length > 0 && (
              <div className={css.files}>
                {files.map((id) => {
                  const name = api.files.find((file) => file.id === id)?.name ?? "文件已不可用";
                  return (
                    <Button
                      key={id}
                      variant="secondary"
                      aria-label={`移除文件：${name}`}
                      type="button"
                      title={`移除文件：${name}`}
                      onClick={() => patch({ fileIds: files.filter((fileId) => fileId !== id) })}
                    >
                      <span className={css.cut}>{name}</span>
                      <X aria-hidden />
                    </Button>
                  );
                })}
              </div>
            )}
          </>
        )}
      </section>
      <section className={css.section}>
        <h3 className={css.heading}>结果处理</h3>
        <div className={css.two}>
          <Choice
            label="资料归档"
            {...form.field("storage")}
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
          </Choice>
          <Choice
            label="待办规则"
            {...form.field("action")}
            value={spec.action}
            onChange={(e) => patch({ action: e.target.value as AutomationSpec["action"] })}
          >
            {(Object.keys(actions) as AutomationSpec["action"][]).map((key) => (
              <option key={key} value={key}>
                {actions[key]}
              </option>
            ))}
          </Choice>
        </div>
        <label className={css.check}>
          错过执行时间后补跑
          <ManagementSwitch
            checked={spec.catchUp}
            label="错过执行时间后补跑"
            disabled={api.busy}
            onCheckedChange={(catchUp) => patch({ catchUp })}
          />
        </label>
      </section>
    </Editor>
  );
}

function ConfirmRemoval({
  state,
}: {
  state: Extract<Modal, { type: "removeItem" | "removeSub" }>;
}) {
  const { api, send, modal, go, page } = useBoard();
  const cancel = useRef<HTMLButtonElement>(null);
  const sub = state.type === "removeSub";
  const target = sub ? state.subscription : state.item;
  async function remove() {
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
    <Dialog
      title={sub ? "删除订阅？" : "删除待办？"}
      size="sm"
      initialFocus={cancel}
      busy={api.busy}
      showClose={false}
      onClose={() => modal(null)}
      description={
        sub
          ? "「" + state.subscription.name + "」将停止推送，已有记录和归档资料会保留。"
          : "「" + state.item.title + "」将从待办中删除。相关订阅和执行记录会保留。"
      }
      footer={
        <>
          <Button
            ref={cancel}
            type="button"
            variant="outline"
            disabled={api.busy}
            onClick={() => modal(null)}
          >
            取消
          </Button>
          <Button type="button" variant="destructive" loading={api.busy} onClick={remove}>
            确认删除
          </Button>
        </>
      }
    >
      {api.error && <ManagementNotice tone="danger">{api.error}</ManagementNotice>}
    </Dialog>
  );
}

export function Dialogs({ state }: { state: Modal }) {
  if (state.type === "new") return <NewSubscription />;
  if (state.type === "editor") return <SubscriptionEditor proposal={state.proposal} />;
  if (state.type === "item") return <TaskEditor item={state.item} />;
  return <ConfirmRemoval state={state} />;
}
