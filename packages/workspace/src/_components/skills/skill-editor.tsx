import { useId, useRef, type RefObject } from "react";
import { Button, IconButton } from "@best/ui/button";
import { ManagementSwitch } from "../management";
import { Menu } from "@best/ui/menu";
import { Ellipsis, Trash2 } from "lucide-react";
import { Input } from "@best/ui/input";
import { Textarea } from "@best/ui/textarea";
import type { useSkills } from "./use-skills";
import type { ToolCatalog } from "./use-skill-tools";
import { SkillResources } from "./skill-resources";
import styles from "./skills.module.css";

type EditorProps = {
  state: ReturnType<typeof useSkills>;
  tools: ToolCatalog;
  nameRef: RefObject<HTMLInputElement | null>;
  formId: string;
};

function SkillMenu({ onDelete }: { onDelete: () => void }) {
  const portal = useRef<HTMLDivElement>(null);
  return (
    <Menu.Root>
      <Menu.Trigger
        type="button"
        render={<IconButton aria-label="更多操作" />}
        title="更多操作"
      >
        <Ellipsis aria-hidden />
      </Menu.Trigger>
      <div ref={portal} />
      <Menu.Content
        container={portal}
        positioner={{ align: "end", sideOffset: 4 }}
        aria-label="技能操作"
      >
        <Menu.Item tone="danger" onClick={onDelete}>
          <Trash2 size={15} aria-hidden />
          删除技能
        </Menu.Item>
      </Menu.Content>
    </Menu.Root>
  );
}

export function SkillEditor({ state, tools, nameRef, formId }: EditorProps) {
  const { draft, fields, edit, creating, failure } = state;
  const id = useId();

  function inputProps(field: "name" | "slug" | "description" | "instructions") {
    return {
      id: `${id}-${field}`,
      name: field,
      value: draft[field],
      readOnly: state.busy,
      required: field !== "description",
      "aria-invalid": !!fields[field],
      "aria-describedby": fields[field] ? `${id}-${field}-error` : undefined,
      onChange: (
        event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>,
      ) => edit(field, event.target.value),
    };
  }

  function error(field: keyof typeof fields) {
    return (
      fields[field] && (
        <p role="alert" id={`${id}-${field}-error`} className={styles.error}>
          {fields[field]}
        </p>
      )
    );
  }

  return (
    <form
      id={formId}
      className={styles.editor}
      autoComplete="off"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        const form = event.currentTarget;
        void state.save().then(() =>
          requestAnimationFrame(() => {
            const invalid = form.querySelector<HTMLElement>(
              '[aria-invalid="true"]',
            );
            if (invalid) invalid.focus();
            else
              form
                .querySelector('[role="alert"]')
                ?.scrollIntoView({ block: "nearest" });
          }),
        );
      }}
    >
      <div className={styles.title}>
        <h2>技能配置</h2>
        {state.selected && (
          <span className={styles.version}>
            云端个人 · 修订 {state.selected.version}
            {draft.sourceVersion && ` · 来源版本 ${draft.sourceVersion}`}
          </span>
        )}
        {!creating && !state.busy && (
          <SkillMenu onDelete={state.requestDelete} />
        )}
      </div>
      <div className={styles.duo}>
        <div className={styles.field}>
          <label htmlFor={`${id}-name`}>名称</label>
          <Input
            ref={nameRef}
            {...inputProps("name")}
            placeholder="输入技能名称"
          />
          {error("name")}
        </div>
        <div className={styles.field}>
          <label htmlFor={`${id}-slug`}>技能标识</label>
          <Input
            {...inputProps("slug")}
            className={styles.slug}
            autoCapitalize="none"
            spellCheck={false}
            placeholder="小写字母、数字和连字符"
          />
          {error("slug")}
        </div>
      </div>
      <div className={styles.field}>
        <label htmlFor={`${id}-description`}>描述</label>
        <Input
          {...inputProps("description")}
          placeholder={
            draft.autoTrigger
              ? "说明用途和适用场景，帮助模型判断何时使用（选填）"
              : "简述技能的用途（选填）"
          }
        />
        {error("description")}
      </div>
      <div className={styles.field}>
        <div className={styles.instructions}>
          <label htmlFor={`${id}-instructions`}>技能指令</label>
          <span>
            <svg
              width="17"
              height="17"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinejoin="round"
              aria-hidden
            >
              <rect x="2" y="5" width="20" height="14" rx="2" />
              <path d="M6 15V9l3 3.5L12 9v6m2-2 2.5 2.5L19 13m-2.5 2V9" />
            </svg>
            Markdown
          </span>
        </div>
        <Textarea
          {...inputProps("instructions")}
          spellCheck={false}
          placeholder="写下技能应遵循的步骤、规则和输出格式"
        />
        {error("instructions")}
      </div>
      <SkillResources
        draft={draft}
        tools={tools}
        disabled={state.busy}
        onChange={state.editTools}
      />
      {error("requires")}
      {error("optional")}
      {error("references")}
      {error("sourceVersion")}
      <div className={styles.matching}>
        <div className={styles.matchSetting}>
          允许自动匹配
          <ManagementSwitch
            label="允许自动匹配"
            checked={draft.autoTrigger}
            title={
              creating
                ? "保存时应用此设置"
                : "立即更新自动匹配设置，不会提交表单内容"
            }
            aria-describedby={`${id}-privacy`}
            disabled={state.busy}
            onCheckedChange={() => state.toggle("autoTrigger")}
          />
        </div>
        <p id={`${id}-privacy`}>
          选中的技能指令和按需读取的引用会发给当前会话模型。未手选时，只有已启用且允许自动匹配的技能才会参与。
          当候选较多、需要 Zev
          筛选时，会将本轮必要的脱敏文本、技能名称和短描述发给
          Zev。当前模型决定是否使用其中一个。
        </p>
      </div>
      {failure?.action === "save" && (
        <p role="alert" className={styles.error}>
          {failure.message}
          {state.stale && (
            <Button type="button" variant="link" onClick={state.reload}>
              重新加载
            </Button>
          )}
        </p>
      )}
    </form>
  );
}
