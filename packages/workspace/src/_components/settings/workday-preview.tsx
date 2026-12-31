import { useId, useState } from "react";
import { LayoutGrid, List } from "lucide-react";
import type { ActionItem, AutomationRun, AutomationSubscription } from "@best/contracts";
import { Button, IconButton } from "@best/ui/button";
import { Dialog } from "@best/ui/dialog";
import { Input } from "@best/ui/input";
import { ResourceCards } from "../../chat/_components/resource-space/preview";
import type { Resource } from "../../chat/_components/resource-space/model";
import { SubscriptionRow, TaskRow, TodayHero } from "../automation/board-rows";
import { blank, Heading } from "../automation/model";
import { ManagementFilters, ManagementSearch } from "../management";
import css from "./workday-preview.module.css";

const sections = [
  { value: "today", label: "今日工作台" },
  { value: "subscriptions", label: "我的订阅" },
  { value: "tasks", label: "待我处理" },
  { value: "files", label: "资料空间" },
] as const;
type Section = (typeof sections)[number]["value"];

const article = {
  title: "如何判断一项投入还值得继续？",
  summary: "从产品改版的例子出发，区分已经付出的成本和下一步的选择。",
  body: "团队花了三周设计新首页。试用时，用户在旧版里反而更快找到常用功能。还要继续做新版吗？",
  alert: false,
};
const date = new Date(2026, 0, 6, 8, 30);
const stamp = date.toISOString();
const base = { version: 1, createdAt: stamp, updatedAt: stamp };
const initialTask: ActionItem = {
  ...base, id: "task", title: "整理首页试用反馈", detail: "记录用户寻找常用功能时遇到的问题。",
  status: "open", dueAt: null,
};
const files: Resource[] = [
  { name: "决策练习.md", type: "document" as const, text: article.body },
  { name: "首页评审纪要.txt", type: "meeting" as const, text: initialTask.detail },
].map(({ name, type, text }) => ({
  id: name, name, type, source: "cloud", path: "学习记录/" + name, updated: date.getTime(),
  read: async () => ({ kind: "text", name, text }),
}));

// Only local state is passed to the same presentation components as the live
// workbench. No workspace, device or subscription client is mounted here.
export function WorkdayPreview() {
  const [section, choose] = useState<Section>("today");
  const [task, updateTask] = useState(initialTask);
  const [subscription, update] = useState<AutomationSubscription>(() => ({
    ...blank(), ...base, enabled: true, id: "subscription", name: "每日认知拓展",
    prompt: "从一个生活或工作场景出发，讲解一个思维模型。", nextRunAt: null,
  }));
  const [read, mark] = useState(false);
  const [editing, edit] = useState(false);
  const [detail, show] = useState<{ title: string; text: string }>();
  const [query, search] = useState("");
  const [stars, star] = useState<string[]>([]);
  const [rows, toggle] = useState(true);
  const form = useId();
  const run: AutomationRun = {
    id: "issue", subscriptionId: subscription.id, name: subscription.name, kind: subscription.kind,
    executor: "cloud", status: "completed", scheduledAt: stamp, finishedAt: stamp, read,
    starred: false, manual: false, output: article,
  };
  function openArticle() {
    mark(true);
    show({ title: article.title, text: article.body });
  }
  return (
    <div data-workday-preview="">
      <div className={css.tabs}>
        <ManagementFilters<Section> label="工作台示例页面" value={section} options={sections} onChange={choose} />
      </div>
      <div className={css.stage}>
        {section === "today" && (
          <TodayHero run={run} onOpen={openArticle} onCreate={() => edit(true)}
            onAsk={() => choose("subscriptions")} />
        )}
        {section === "subscriptions" && (
          <SubscriptionRow subscription={subscription} runs={[run]} onOpen={openArticle}
            onEdit={() => edit(true)} onEnabled={enabled => update({ ...subscription, enabled })} />
        )}
        {(section === "today" || section === "tasks") && (
          <>
            {section === "today" && <Heading title="待我处理" count={task.status === "open" ? 1 : 0} />}
            <TaskRow item={task} now={date}
              onStatus={status => updateTask({ ...task, status })}
              onOpen={() => show({ title: task.title, text: task.detail })} />
          </>
        )}
        {section === "files" && (
          <div className={css.files}>
            <div className={css.tools}>
              <ManagementSearch label="搜索示例资料" value={query} onChange={search} />
              <IconButton type="button" aria-label={rows ? "切换网格" : "切换列表"} onClick={() => toggle(!rows)}>
                {rows ? <LayoutGrid aria-hidden /> : <List aria-hidden />}
              </IconButton>
            </div>
            <ResourceCards items={files.filter(file => file.path.includes(query.trim()))}
              rows={rows} stars={stars}
              star={id => star(ids => ids.includes(id) ? ids.filter(key => key !== id) : [...ids, id])}
              open={id => show({ title: id, text: id === files[0].id ? article.body : task.detail })} />
          </div>
        )}
      </div>
      {editing && (
        <Dialog title="编辑示例订阅" onClose={() => edit(false)} size="sm"
          footer={<>
            <Button variant="outline" onClick={() => edit(false)}>取消</Button>
            <Button type="submit" form={form}>保存</Button>
          </>}>
          <form id={form} onSubmit={event => {
            event.preventDefault();
            const time = new FormData(event.currentTarget).get("time");
            if (typeof time === "string" && time) update({ ...subscription, time });
            edit(false);
          }}>
            <label className={css.time}>推送时间
              <Input type="time" name="time" defaultValue={subscription.time} required />
            </label>
          </form>
        </Dialog>
      )}
      {detail && <Dialog title={detail.title} onClose={() => show(undefined)}>{detail.text}</Dialog>}
    </div>
  );
}
