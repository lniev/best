import { Button } from "@best/ui/button";
import { ManagementSelect } from "../management";
import {
  SKILL_LIMITS,
  SKILL_PACKAGE_LIMITS,
  type SkillDependencies,
  type SkillTool,
} from "@best/contracts";
import type { SkillDraft } from "../../_lib/skills";
import {
  changeDependency,
  type DependencyChoice,
  type ToolCatalog,
} from "./use-skill-tools";
import styles from "./skills.module.css";

const statuses: Record<SkillTool["status"], string> = {
  available: "可用",
  disconnected: "未连接",
  forbidden: "当前账号无权限",
  disabled: "已停用",
  unavailable: "不可用",
};

type ResourceProps = {
  draft: SkillDraft;
  tools: ToolCatalog;
  disabled?: boolean;
  onChange?: (dependencies: SkillDependencies) => void;
};

export function SkillResources({
  draft,
  tools,
  disabled,
  onChange,
}: ResourceProps) {
  const { references = [], requires = [], optional = [], instructions } = draft;
  const catalog = new Map(tools.items.map((tool) => [tool.id, tool]));
  const ids = new Set([...requires, ...optional]);
  if (onChange) for (const id of catalog.keys()) ids.add(id);
  const length = instructions.length;
  const limit = SKILL_PACKAGE_LIMITS.turn;
  const total = references.reduce(
    (size, file) => size + file.content.length,
    length,
  );

  return (
    <section className={styles.resources} aria-label="指令预算、引用和工具">
      <p>
        正文 {length} / {SKILL_LIMITS.instructions} 字符 ·
        每轮正文与已读引用合计上限 {limit}（按 UTF-16 计）
      </p>
      {total > limit && (
        <p className={styles.error} role="status">
          {length > limit
            ? "可保存，但正文超出单轮上限。请缩短指令，长资料可放进引用文件。"
            : "单轮无法读完所有引用，请按需使用或拆分资料。"}
        </p>
      )}
      {references.length > 0 && (
        <>
          <h3>引用文件（{references.length}）</h3>
          {references.map(({ path, content }) => (
            <details key={path}>
              <summary>
                {path} · {content.length} 字符
              </summary>
              <pre>{content}</pre>
            </details>
          ))}
        </>
      )}
      <h3>
        只读工具
        {!tools.loading && !tools.failed && (
          <Button
            variant="link"
            size="sm"
            className={styles.refresh}
            type="button"
            disabled={disabled}
            onClick={tools.refresh}
          >
            刷新状态
          </Button>
        )}
      </h3>
      <p>
        声明工具不会获得权限，调用时会再次核验。必需工具不可用时请自行提供数据，可选工具缺失时仍可使用文本。
      </p>
      {tools.loading ? (
        <p role="status">正在核对工具状态…</p>
      ) : tools.failed ? (
        <p role="alert" className={styles.error}>
          无法读取工具列表，已保留声明。
          <Button
            variant="link"
            size="sm"
            type="button"
            disabled={disabled}
            onClick={tools.refresh}
          >
            重试
          </Button>
        </p>
      ) : !ids.size ? (
        <p>
          {onChange
            ? "当前账号暂无可选工具，可保存纯指令技能。"
            : "未声明工具依赖。"}
        </p>
      ) : null}
      {Array.from(ids, (id) => {
        const tool = catalog.get(id);
        const choice = requires.includes(id)
          ? "requires"
          : optional.includes(id)
            ? "optional"
            : "none";
        const available = tool?.status === "available";
        const status = tool
          ? statuses[tool.status]
          : tools.loading
            ? "核对中"
            : tools.failed
              ? "无法核实"
              : "未找到此版本或无权限";
        return (
          <div className={styles.tool} key={id}>
            <div>
              <bdi>{tool?.name ?? id}</bdi> · {status}
              {tool && (
                <p>
                  {id} · {tool.description}
                </p>
              )}
            </div>
            {onChange ? (
              <ManagementSelect
                aria-label={`${id} 依赖设置`}
                value={choice}
                disabled={disabled || (!available && choice === "none")}
                onChange={(event) =>
                  onChange(
                    changeDependency(
                      draft,
                      tool,
                      id,
                      event.target.value as DependencyChoice,
                    ),
                  )
                }
              >
                <option value="none">不使用</option>
                <option value="requires" disabled={!available}>
                  必需
                </option>
                <option value="optional" disabled={!available}>
                  可选
                </option>
              </ManagementSelect>
            ) : (
              <strong>{choice === "requires" ? "必需" : "可选"}</strong>
            )}
          </div>
        );
      })}
    </section>
  );
}
