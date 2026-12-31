import { useEffect, useState } from "react";
import { Button } from "@best/ui/button";
import { Monitor } from "lucide-react";
import { CommandApproval, QuestionCard } from "../approval-card";
import { ComputerApprovalDialog } from "../computer-approval";
import { CookieImportView } from "../cookie-import-view";
import { FeedbackState } from "../feedback";
import { ManagementFilters, ManagementSelect } from "../management";
import { PluginTaskPreview } from "../plugin-tasks/plugin-task-preview";
import { ToolApproval } from "../../chat/_components/chat-confirmation";
import css from "./feedback-preview.module.css";

const pages = [
  { value: "command", label: "命令审批" },
  { value: "question", label: "追问" },
  { value: "computer", label: "电脑操作" },
  { value: "cookies", label: "Cookie 导入" },
  { value: "plugins", label: "插件运行" },
  { value: "status", label: "异常与加载" },
] as const;
type Page = typeof pages[number]["value"];

function Scenario<T extends string>({ value, options, select }: {
  value: T;
  options: Record<T, string>;
  select(value: T): void;
}) {
  return (
    <label className={css.scenario}>
      示例状态
      <ManagementSelect aria-label="示例状态" value={value} onChange={event => select(event.currentTarget.value as T)}>
        {Object.entries<string>(options).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </ManagementSelect>
    </label>
  );
}

const commands = {
  project: "项目命令", network: "临时联网", tool: "远程工具", expired: "审批超时",
};
function DecisionExample({ mode }: { mode: keyof typeof commands }) {
  const [deadline] = useState(() => Date.now() + (mode === "expired" ? -1000 : 300000));
  const [result, setResult] = useState("");
  const [release, sendResult] = useState(false);
  if (result) return (
    <FeedbackState tone="info" title={result} description="示例不会执行命令、修改权限或向外发送数据。"
      actions={<Button variant="outline" onClick={() => { setResult(""); sendResult(false); }}>再试一次</Button>} />
  );
  if (mode === "tool") {
    const source = {
      service: "示例日历", name: "listEvents", origin: "https://calendar.example.invalid",
      source: { kind: "direct" as const }, modelName: "示例模型", expiresAt: new Date(deadline).toISOString(),
    };
    return (
      <ToolApproval key={release ? "release" : "invoke"}
        preview={release
          ? { ...source, phase: "release", output: { events: ["10:30 发布前检查"] } }
          : { ...source, phase: "invoke", arguments: { range: "今天" }, hasCredential: false }}
        onStop={() => setResult("已停止示例")}
        decide={decision => {
          if (decision === "deny") setResult(release ? "已拒绝发送结果" : "已拒绝本次调用");
          else if (!release) sendResult(true);
          else setResult("已确认示例结果的接收方");
        }} />
    );
  }
  const network = mode === "network";
  return (
    <CommandApproval
      title={network ? "允许执行检查脚本？" : "允许执行命令？"}
      source="示例项目 · 发布检查" expiresAt={deadline} allowNetwork={network}
      detail={network ? "pnpm run check:links" : "pnpm run typecheck"}
      remember={network ? undefined : "允许后，本次会话中可重复执行此类命令。"}
      persist={network ? undefined : "选择「本项目始终允许」后，该 Agent 在本项目的后续任务中也可执行命令。"}
      onDecision={(choice, online) => {
        const labels = { deny: "已拒绝", once: "仅本次允许", session: "本会话允许", project: "本项目始终允许" };
        setResult(labels[choice] + (online ? " · 已勾选临时联网" : ""));
      }} />
  );
}

function CommandExample() {
  const [mode, select] = useState<keyof typeof commands>("project");
  return (
    <>
      <Scenario<keyof typeof commands> options={commands} value={mode} select={select} />
      <DecisionExample key={mode} mode={mode} />
    </>
  );
}

function QuestionExample() {
  const [result, setResult] = useState("");
  if (result) return (
    <FeedbackState tone="info" title={result} description="示例回答只保留在当前预览中。"
      actions={<Button variant="outline" onClick={() => setResult("")}>再试一次</Button>} />
  );
  return (
    <QuestionCard source="Claude Code · 示例项目" questions={[
      {
        header: "功能范围", question: "调整变更面板时，需要保留哪些功能？", multiSelect: false,
        options: [
          { label: "保留现有功能 (Recommended)", description: "只调整顶部栏和文件列表，保留搜索、筛选和提交操作。" },
          { label: "精简面板", description: "只展示项目名、文件列表和差异。" },
        ],
      },
      {
        header: "查看方式", question: "希望支持哪些文件视图？", multiSelect: true,
        options: [
          { label: "列表", description: "集中列出变更的文件。" },
          { label: "目录树", description: "按文件夹分组，可以展开或收起。" },
        ],
      },
    ]} onAnswer={answers => setResult(answers ? "已回答 2 个问题" : "已取消回答")} />
  );
}

function ComputerExample() {
  const [open, show] = useState(false);
  const [outcome, setOutcome] = useState("");
  function close(label: string) {
    show(false);
    setOutcome(label);
  }
  return (
    <>
      <FeedbackState tone="info" title={outcome || "查看示例窗口"}
        description="体验允许、拒绝或停止并接管。示例不会查看屏幕或操作设备。"
        actions={<Button type="button" onClick={() => show(true)}><Monitor aria-hidden />打开授权示例</Button>} />
      {open && (
        <ComputerApprovalDialog agentName="示例 Agent" action="查看窗口"
          message="允许当前任务查看“发布清单”窗口，核对检查结果吗？"
          choices={["本轮允许", "始终允许"]}
          onDecide={choice => close(choice === null ? "已拒绝示例请求" : choice === 0 ? "已选择本轮允许" : "已选择始终允许")}
          onStop={() => close("示例已停止，已交还控制权")} />
      )}
    </>
  );
}

const cookies = { ready: "选择来源", loading: "正在检测", error: "检测失败", partial: "部分成功", done: "已完成" };
function CookieExample() {
  const [mode, select] = useState<keyof typeof cookies>("ready");
  return (
    <>
      <Scenario<keyof typeof cookies> options={cookies} value={mode} select={select} />
      <CookieImportView key={mode} example initialState={mode} />
    </>
  );
}

const states = { error: "加载失败", loading: "加载中", empty: "暂无数据", warning: "部分失败", success: "已完成" };
function StatusExample() {
  const [mode, select] = useState<keyof typeof states>("error");
  const [retrying, retry] = useState(false);
  useEffect(() => {
    if (!retrying) return;
    const timer = window.setTimeout(() => { retry(false); select("success"); }, 1200);
    return () => window.clearTimeout(timer);
  }, [retrying]);
  return (
    <>
      <Scenario options={states} value={mode} select={value => { retry(false); select(value); }} />
      {mode === "error" && <FeedbackState tone="error" title="暂时无法加载任务列表"
        description="请检查网络连接后重试。已提交的任务不受影响。"
        actions={<Button variant="outline" onClick={() => { select("loading"); retry(true); }}>重新加载</Button>} />}
      {mode === "loading" && <FeedbackState tone="loading" title="正在加载任务列表…"
        actions={<Button variant="ghost" onClick={() => { retry(false); select("error"); }}>取消加载</Button>} />}
      {mode === "warning" && <FeedbackState tone="warning" title="已完成 3 项，1 项失败"
        description="导出报告失败。其他三项结果仍可查看。" />}
      {mode === "empty" && <FeedbackState tone="empty" title="还没有任务" description="运行插件后，任务会出现在这里。" />}
      {mode === "success" && <FeedbackState tone="success" title="任务列表已更新" description="已加载 4 条记录。" />}
    </>
  );
}

export default function FeedbackPreview() {
  const [page, select] = useState<Page>("command");
  return (
    <div className={css.preview} data-feedback-preview="">
      <header>
        <ManagementFilters<Page> label="授权与反馈类型" options={pages} value={page} onChange={select} />
      </header>
      <div className={page === "plugins" ? css.tasks : css.body}>
        {page === "command" && <CommandExample />}
        {page === "question" && <QuestionExample />}
        {page === "computer" && <ComputerExample />}
        {page === "cookies" && <CookieExample />}
        {page === "plugins" && <PluginTaskPreview />}
        {page === "status" && <StatusExample />}
      </div>
      <p className={css.caption}>仅使用示例数据，不会更改权限、导入数据或运行插件。</p>
    </div>
  );
}
