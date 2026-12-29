import type { SkillSummary } from "@best/contracts";
import {
  Calendar,
  ChartNoAxesColumnIncreasing,
  CodeXml,
  Database,
  FileSearch,
  FileText,
  Highlighter,
  Languages,
  Layers,
  Mail,
  SquareCheck,
  TriangleAlert,
  UsersRound,
  type LucideIcon,
} from "lucide-react";

// Summaries have no icon field. Classify locally by purpose, never by list position.
const categories = [
  [/日程|日历|日报|周报|月报|calendar|schedule|weekly/i, Calendar, "blue"],
  [/需求|调研|检索|research|requirements?|search/i, FileSearch, "violet"],
  [/会议|纪要|团队|meeting|team/i, UsersRound, "green"],
  [/数据库|查询|sql|database/i, Database, "indigo"],
  [/文案|润色|改写|写作|polish|rewrite|writing/i, Highlighter, "orange"],
  [/翻译|译文|语言|translat|language/i, Languages, "blue"],
  [/故障|异常|排查|诊断|debug|incident|troubleshoot/i, TriangleAlert, "red"],
  [/项目|复盘|规划|project|review|planning/i, Layers, "violet"],
  [/邮件|邮箱|mail/i, Mail, "blue"],
  [/代码|编程|脚本|code|script/i, CodeXml, "green"],
  [
    /数据|图表|指标|统计|data|chart|analytics/i,
    ChartNoAxesColumnIncreasing,
    "sky",
  ],
  [/测试|检查|验收|清单|test|checklist/i, SquareCheck, "green"],
] as const satisfies readonly [RegExp, LucideIcon, string][];

export function skillDirectoryIcon({
  name,
  slug,
}: Pick<SkillSummary, "name" | "slug">) {
  const category =
    categories.find(([pattern]) => pattern.test(name)) ??
    categories.find(([pattern]) => pattern.test(slug));
  return category
    ? { Icon: category[1], tone: category[2] }
    : { Icon: FileText, tone: "blue" };
}
