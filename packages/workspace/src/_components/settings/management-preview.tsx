import { useId, useRef, useState } from "react";
import { Tabs } from "@base-ui/react/tabs";
import { BookOpen, CalendarDays, FileText, Puzzle, Server } from "lucide-react";
import { Button } from "@best/ui/button";
import { Dialog } from "@best/ui/dialog";
import { Input } from "@best/ui/input";
import type { Appearance } from "../../_hooks/use-appearance";
import { WorkspaceProvider } from "../../session";
import {
  ManagementBadge, ManagementFilters, ManagementNotice, ManagementPage, ManagementRow, ManagementSwitch,
} from "../management";
import { DirectoryHeader, type Category } from "../skills/catalog";
import { AgentManagement } from "./agents/index";
import { GeneralSettings } from "./settings-layout";
import styles from "./management-preview.module.css";

const initialItems = [
  { id: "notes", name: "文档助手", detail: "整理工作记录，提炼关键结论", icon: FileText, enabled: true, kinds: ["plugins", "apps"] },
  { id: "review", name: "代码审查", detail: "检查这次变更并列出需要关注的文件", icon: Puzzle, enabled: false, kinds: ["plugins"] },
  { id: "calendar", name: "团队日历", detail: "查看团队安排和会议", icon: CalendarDays, enabled: true, kinds: ["apps"] },
  { id: "search", name: "资料搜索", detail: "远程 HTTP · 3 个工具", icon: Server, enabled: true, kinds: ["mcp"] },
  { id: "report", name: "周报整理", detail: "根据本周记录生成工作摘要", icon: BookOpen, enabled: false, kinds: ["skills"] },
];
type Example = (typeof initialItems)[number];
const categories: Category[] = ["plugins", "apps", "mcp", "skills"];
const pages = [
  { value: "catalog", label: "扩展目录" },
  { value: "general", label: "通用设置" },
  { value: "agents", label: "Agent 管理" },
] as const;

function EntryDrawer({ item, onClose, save }: {
  item: Example;
  onClose(): void;
  save(name: string): void;
}) {
  const [name, edit] = useState(item.name);
  const input = useRef<HTMLInputElement>(null);
  const warning = useId();
  const invalid = !name.trim();
  const form = useId();
  return (
    <Dialog size="drawer" title="编辑示例" initialFocus={input} onClose={onClose}
      description="仅修改本页示例，重置预览后恢复。"
      footer={<>
        <Button variant="outline" onClick={onClose}>取消</Button>
        <Button type="submit" form={form} disabled={invalid}>保存</Button>
      </>}>
      <form id={form} className={styles.form} onSubmit={event => {
        event.preventDefault();
        if (!invalid) save(name.trim());
      }}>
        <label>
          名称
          <Input ref={input} value={name} maxLength={80} aria-invalid={invalid}
            aria-describedby={invalid ? warning : undefined} onChange={event => edit(event.target.value)} />
        </label>
        {invalid && <ManagementNotice tone="danger" id={warning}>请输入名称。</ManagementNotice>}
      </form>
    </Dialog>
  );
}

function DirectoryExample() {
  const [items, setItems] = useState(initialItems);
  const [active, select] = useState<Category>("plugins");
  const [query, search] = useState("");
  const [editing, edit] = useState<Example>();
  const groups = categories.map(id => {
    const entries = items.filter(item => item.kinds.includes(id));
    return { id, entries, count: entries.length };
  });
  const results = items.filter(item => item.kinds.includes(active) &&
    (item.name + " " + item.detail).toLowerCase().includes(query.trim().toLowerCase()));

  function change(id: string, patch: Partial<Pick<Example, "name" | "enabled">>) {
    setItems(current => current.map(item => item.id === id ? { ...item, ...patch } : item));
  }
  function choose(next: Category, text = "") {
    select(next);
    search(text);
  }

  return (
    <ManagementPage aria-label="示例扩展目录">
      <Tabs.Root value={active} onValueChange={value => {
        const next = categories.find(id => id === value);
        if (next) choose(next);
      }}>
        <DirectoryHeader active={active} groups={groups} choose={choose} disabled={false}
          search={query} onSearch={search} actions={null} />
        {categories.map(id => (
          <Tabs.Panel key={id} value={id}>
            {id === active && results.map(item => (
              <ManagementRow key={item.id} title={item.name}
                icon={<item.icon aria-hidden />}
                description={item.detail}
                trigger={{ "aria-label": "编辑示例：" + item.name, "aria-haspopup": "dialog", onClick: () => edit(item) }}
                badges={<>
                  {item.kinds.length > 1 && <ManagementBadge>双用途</ManagementBadge>}
                  {!item.enabled ? <ManagementBadge>已停用</ManagementBadge> :
                    id === "mcp" && <ManagementBadge tone="success">已连接</ManagementBadge>}
                </>}
                actions={
                  <ManagementSwitch label={item.name + " 启用状态"} checked={item.enabled}
                    onCheckedChange={enabled => change(item.id, { enabled })} />
                }
              />
            ))}
            {id === active && !results.length && (
              <ManagementNotice actions={<Button variant="outline" onClick={() => search("")}>清空搜索条件</Button>}>
                未找到匹配的项目
              </ManagementNotice>
            )}
          </Tabs.Panel>
        ))}
      </Tabs.Root>
      {editing && (
        <EntryDrawer item={editing} onClose={() => edit(undefined)} save={name => {
          change(editing.id, { name });
          search("");
          edit(undefined);
        }} />
      )}
    </ManagementPage>
  );
}

export function ManagementPreview() {
  const [page, select] = useState<(typeof pages)[number]["value"]>("catalog");
  const [appearance, setAppearance] = useState<Appearance>("system");
  const [feedback, setFeedback] = useState("");
  return (
    <div data-management-preview="">
      <div className={styles.sections}>
        <ManagementFilters label="示例管理页面" options={pages} value={page}
          onChange={next => { select(next); setFeedback(""); }} />
      </div>
      {page === "catalog" && <DirectoryExample />}
      {page === "general" && (
        <GeneralSettings appearance={appearance} setAppearance={setAppearance}
          username="示例账号" accountAction={<ManagementBadge>仅预览</ManagementBadge>} />
      )}
      {page === "agents" && (
        // Never inherit the desktop login handler, clients or native management slots.
        <WorkspaceProvider>
          <AgentManagement
            models={[{ id: "preview", name: "示例模型", isDefault: true }]}
            disabled={false} busy={false} checkingModels={false}
            reloadModels={() => setFeedback("已刷新示例模型列表。")}
            onChat={() => setFeedback("当前为预览模式，未创建真实会话。")}
          />
          {feedback && <div className={styles.feedback}><ManagementNotice>{feedback}</ManagementNotice></div>}
        </WorkspaceProvider>
      )}
    </div>
  );
}
