import { useEffect, useRef, useState } from "react";
import { Bot, Cloud, CodeXml, Layers, Moon, X } from "lucide-react";
import type { DesktopAgentId, PartMessage } from "@best/contracts";
import { Button, IconButton } from "@best/ui/button";
import { Popover } from "@best/ui/popover";
import { AgentChooser } from "../../chat/_components/agent-picker";
import { ChatInput, ChatTextArea } from "../../chat/_components/chat-input";
import { ChatQuestion, ReplyBody } from "../../chat/_components/message-view";
import { ContextUsagePopover } from "../../chat/_components/context-usage";
import { MessageFind } from "../../chat/_components/message-find";
import { ModelPicker, type ModelChoice } from "../../chat/_components/model-picker/index";
import { PermissionMenu } from "../../chat/_components/permission-menu";
import type { Permission } from "../../chat/_components/permission-options";
import { SkillChooser } from "../../chat/_components/skill-picker";
import { TurnRail, type RailTurn } from "../../chat/_components/turn-rail";
import { ToolToolbar } from "../tool-panel";
import css from "./choices-preview.module.css";

const agents: { id: DesktopAgentId; name: string; models: ModelChoice[] }[] = [
  { id: "codex", name: "Codex", models: [
    { id: "code", name: "代码模型", efforts: ["low", "medium", "high", "xhigh"], supportsFast: true },
    { id: "lite", name: "轻量模型" },
  ] },
  { id: "kimi", name: "Kimi Code", models: [
    { id: "default", name: "默认", efforts: ["low", "high"] }, { id: "fast", name: "快速模型" },
  ] },
  { id: "cloud", name: "Everon Cloud", models: [
    { id: "cloud", name: "云端模型", efforts: ["none", "low", "high"] },
  ] },
];
function icon(id: DesktopAgentId, size: number) {
  const Icon = id === "cloud" ? Cloud : id === "codex" ? CodeXml : id === "kimi" ? Moon : Bot;
  return <Icon aria-hidden size={size} />;
}

const skills = [
  { id: "review", slug: "review", name: "代码审查", description: "检查本轮改动和潜在风险" },
  { id: "test", slug: "test-plan", name: "测试计划", description: "列出关键场景和验收步骤" },
  { id: "notes", slug: "release-notes", name: "发布说明", description: "整理面向用户的更新内容" },
];
const projects = [{ id: "web", name: "任务清单" }, { id: "docs", name: "帮助中心" }];
const history: RailTurn[] = [
  { id: "t1", question: "保存按钮偶尔会提交两次，怎么排查？", answer: "先在网络面板筛选保存请求。连续点两次，确认浏览器发了几次请求。" },
  { id: "t2", question: "确实发了两次请求。", answer: "在第一次点击后禁用按钮。等待接口响应，结束后再恢复按钮。" },
  { id: "t3", question: "保存失败怎么办？", answer: "保留输入，提示用户重试。在 finally 里恢复按钮，避免页面一直显示保存中。" },
  { id: "t4", question: "还有哪些场景需要验证？", answer: "分别检查连续点击、网络超时、失败后重试。也要确认键盘提交和点击按钮走同一条路径。" },
];

function parts(turns: RailTurn[]): PartMessage[] {
  return turns.flatMap(turn => [
    { id: turn.id, role: "user" as const, parts: [{ id: "text", type: "markdown" as const, text: turn.question }] },
    { id: turn.id + "-reply", role: "assistant" as const, parts: [{ id: "text", type: "markdown" as const, text: turn.answer }] },
  ]);
}

function UsageExample({ cloud }: { cloud: boolean }) {
  const [auto, change] = useState(true);
  const [compressed, finish] = useState(false);
  const [compacting, start] = useState(false);
  useEffect(() => {
    if (!compacting) return;
    const timer = window.setTimeout(() => { finish(true); start(false); }, 800);
    return () => window.clearTimeout(timer);
  }, [compacting]);
  return (
    <ContextUsagePopover
      usage={{ window: 100000, used: compressed ? 16200 : 63500, input: 12000, output: 800,
        total: 12800, cached: 9000, tokensPerSecond: 42.6, scope: "turn" }}
      managed={cloud}
      autoCompact={cloud ? undefined : auto}
      setAutoCompact={cloud ? undefined : change}
      compact={cloud ? undefined : () => start(true)}
      compactDisabledReason={!cloud && compressed ? "示例已压缩，重置预览后可再次体验。" : undefined}
      compressed={compressed}
      compacting={compacting}
    />
  );
}

// Every control is scoped to this example. No transport, persisted bookmark
// scope, credentials or permission callbacks are passed to the preview.
export default function ChoicesPreview() {
  const [turns, setTurns] = useState(history);
  const viewport = useRef<HTMLDivElement>(null);
  const [agent, setAgent] = useState(agents[0]);
  const [project, setProject] = useState<string | undefined>(projects[0].id);
  const [model, setModel] = useState(agent.models[0]);
  const [config, configure] = useState<{ effort?: string; fast?: boolean }>({ effort: "high" });
  const [refreshing, setRefreshing] = useState(false);
  const [permission, setPermission] = useState<Permission>("workspace-write");
  const [allowed, allow] = useState(true);
  const [remembered, remember] = useState(true);
  const [skillOpen, toggle] = useState(false);
  const [skill, pick] = useState<string>();
  const [text, edit] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  const cloud = agent.id === "cloud";

  useEffect(() => {
    if (!refreshing) return;
    const timer = window.setTimeout(() => setRefreshing(false), 700);
    return () => window.clearTimeout(timer);
  }, [refreshing]);
  function choose(id: DesktopAgentId, modelId?: string) {
    const next = agents.find(item => item.id === id);
    if (!next) return;
    if (agent !== next) {
      setPermission("workspace-write");
      allow(false);
      remember(false);
    }
    setAgent(next);
    setModel(next.models.find(item => item.id === modelId) ?? next.models[0]);
    configure({});
  }
  function send() {
    if (!text.trim()) return;
    const answer = "这是 " + agent.name + " 的示例回复。当前模型为「" + model.name + "」" +
      (skill ? "，已选用「" + skills.find(item => item.id === skill)?.name + "」" : "") + "。";
    setTurns([...turns, { id: "t" + (turns.length + 1), question: text.trim(), answer }]);
    edit("");
    pick(undefined);
    requestAnimationFrame(() => {
      const el = viewport.current;
      if (el) el.scrollTop = el.scrollHeight;
      field.current?.focus({ preventScroll: true });
    });
  }
  return (
    <div className={css.frame} data-choices-preview="" data-model-pane="">
      <ToolToolbar density="inherit" className={css.header}>
        <AgentChooser agents={agents} current={agent.id} label={agent.name} defaultId="codex"
          projects={projects} projectId={project} density="inherit" renderIcon={icon}
          onChoose={(id, target) => {
            setProject(target ?? undefined);
            setPermission("workspace-write");
            allow(false);
            remember(false);
            choose(id);
          }} />
        <bdi>{projects.find(item => item.id === project)?.name ?? "无项目"}</bdi>
      </ToolToolbar>
      <div className={css.log}>
        <MessageFind active viewport={viewport} read={() => parts(turns)} />
        <TurnRail active viewport={viewport} turns={turns} />
        <div className={css.thread} ref={viewport} tabIndex={0} role="region" aria-label="示例消息">
          {turns.map(turn => (
            <div key={turn.id} className={css.turn} data-turn-id={turn.id}>
              <div data-message-container={turn.id}>
                <div data-message-part="text"><ChatQuestion content={turn.question} /></div>
              </div>
              <div data-message-container={turn.id + "-reply"}>
                <div data-message-part="text"><ReplyBody content={turn.answer} status="completed" allowLinks={false} /></div>
              </div>
            </div>
          ))}
        </div>
      </div>
      <form className={css.form} onSubmit={e => { e.preventDefault(); send(); }}>
        <ChatInput sending={false} canSend={!!text.trim()} canStop={false} onStop={() => {}} controls={
          <>
            <Popover.Root open={skillOpen} onOpenChange={toggle}>
              <Popover.Trigger render={<IconButton type="button" aria-label="选择技能" title="选择技能" />}>
                <Layers aria-hidden />
              </Popover.Trigger>
              <Popover.Content className={css.skills} aria-label="技能" positioner={{ align: "start", side: "top" }}>
                <SkillChooser items={skills} onChoose={id => { pick(id); toggle(false); }} onClose={() => toggle(false)} />
              </Popover.Content>
            </Popover.Root>
            {!cloud && (project ? (
              <PermissionMenu side={false} value={permission} select={setPermission} density="inherit"
                disabled={false} busy={false} grant={allowed ? { tools: ["读取文件"] } : undefined}
                clear={() => allow(false)}
                projectPermissions={remembered ? [{ id: "build", label: "运行构建命令" }] : []}
                forget={() => remember(false)} />
            ) : <span className={css.readonly}>只读</span>)}
            <UsageExample cloud={cloud} key={agent.id} />
            <ModelPicker agentId={agent.id} agentName={agent.name} model={model} models={agent.models} density="inherit"
              agents={agents} chooseAgent={choose} renderAgent={icon} disabled={false}
              canRefresh refreshing={refreshing} refresh={() => setRefreshing(true)}
              {...config} configure={configure} choose={id => choose(agent.id, id)} />
          </>
        }>
          {skill && <Button type="button" variant="secondary" size="sm" onClick={() => pick(undefined)}>
            <Layers aria-hidden />{skills.find(item => item.id === skill)?.name}<X aria-hidden />
          </Button>}
          <ChatTextArea ref={field} value={text} onChange={event => edit(event.currentTarget.value)}
            onSend={send} aria-label="示例输入" placeholder="输入消息，试用当前选择" />
        </ChatInput>
      </form>
      <p className={css.caption}>仅演示本页操作，不发送消息，不更改实际权限。</p>
    </div>
  );
}
