import type { LocalSkillSummary } from './local-skills.js';

// Scoring tiers are adapted from Orca's
// src/shared/native-chat/input/composer/native-chat-picker-match-rank.ts
// (MIT license: desktop/third-party/orca-LICENSE.txt).
const MAX_PROMPT = 4096;
const MAX_DESC = 2048;
const MAX_TERMS = 96;
const MAX_RESULTS = 3;
const MAX_SKILLS = 512;
const ENV = /\$(?:HOME|PATH|USER|PWD|SHELL|TMPDIR|LANG|TERM)\b/g;
// Generic words only act as separators, never as triggers.
const STOP = new Set(
  `
  help please use skill tool code create make with this that the and for from user build tools using when wording want
  can you any need work your does how which will into more get what here file files read write list show project about
  steps have where these then they some them request requests task tasks should including their only like also such must
  text before after best example used based update own change edit find check review setup look today now provide
  process new all fix creating writing enables assists provides general resources specific information something
  questions through working documentation available
  功能 说明 运行 匹配 示例 相关 读取 对于 帮忙 怎么 方法 服务 自动 项目 请求 测试 工作 页面 配置 支持 系统 设计 简单 进行 用户
  文案 管理 完成 效果 根据 输出 调用 参考 设置 方式 英文 中文 开始 另外 然后 可以 完善 一下 优化 直接 清单 输入 请 帮我 这个
  看看 工具 需要 代码 生成 使用 如何 文档 数据 分析 问题 处理 技能 操作 整理 检查 文件 创建 请帮 我看 写一 一个 任务 什么
  内容 当前 执行 查看 把 的 我 帮 写 看 阅读 帮你 帮您 辅助 这份 先看 展示 请你 修复 涉及 指令
`
    .trim()
    .split(/\s+/),
);
// Clear topic terms.
const TOPIC = new Set(['周报', '工单', '表格', '发票']);
const SEGMENT = /\p{Script=Han}+|[\p{Script=Latin}\p{N}]+/gu;
const HAN = /^\p{Script=Han}+$/u;
const HAN_STOP = new RegExp([...STOP].filter((w) => HAN.test(w) && w.length >= 2).join('|'));

const normalize = (text: string, max: number): string =>
  text.slice(0, max).normalize('NFKC').toLowerCase();

// Whole-word latin match (edges must not touch latin letters/digits); CJK substring.
function contains(text: string, term: string): boolean {
  if (HAN.test(term)) return text.includes(term);
  if (!term) return false;
  const isWord = /\p{Script=Latin}|[\p{N}]/u;
  for (let i = text.indexOf(term); i !== -1; i = text.indexOf(term, i + 1)) {
    const before = text[i - 1] ?? ' ';
    const after = text[i + term.length] ?? ' ';
    if (!isWord.test(before) && !isWord.test(after)) return true;
  }
  return false;
}

// Adjacent Han bigrams plus latin words >= 3, stop words filtered, deduped.
function termsOf(text: string, max: number): string[] {
  const out = new Set<string>();
  for (const seg of text.match(SEGMENT) ?? []) {
    if (out.size >= max) break;
    if (HAN.test(seg)) {
      for (const part of seg.split(HAN_STOP)) {
        const chars = [...part];
        for (let i = 0; i + 1 < chars.length && out.size < max; i++) {
          const bigram = chars[i]! + chars[i + 1]!;
          if (!STOP.has(bigram)) out.add(bigram);
        }
      }
    } else {
      if (seg.length >= 3 && !/^\p{N}+$/u.test(seg) && !STOP.has(seg)) out.add(seg);
    }
  }
  return [...out];
}

function score(
  prompt: string,
  promptTerms: string[],
  mentions: Set<string>,
  skill: LocalSkillSummary,
): number {
  const name = normalize(skill.name, MAX_PROMPT);
  const slug = normalize(skill.slug, MAX_PROMPT);
  const slugOk = slug.length >= 2 && !STOP.has(slug);
  const nameOk = name.length >= 2 && !STOP.has(name);
  // 1. Explicit mentions: $slug / /slug as a complete token only.
  if (mentions.has(slug)) return 1000;
  // 2. Full name or slug match.
  if ((slugOk && contains(prompt, slug)) || (nameOk && contains(prompt, name))) return 500;
  let total = 0;
  // 3. Name/slug token intersection: 100 + hit count.
  const keys = new Set([...termsOf(name, MAX_TERMS), ...termsOf(slug, MAX_TERMS)]);
  let hits = 0;
  for (const t of promptTerms) if (keys.has(t)) hits++;
  if (hits > 0) total += 100 + hits;
  // 4. Description matching computed independently.
  if (total === 0) {
    const desc = normalize(skill.description, MAX_DESC);
    let en = 0;
    let zh = 0;
    let topical = false;
    for (const t of promptTerms) {
      if (!contains(desc, t)) continue;
      if (HAN.test(t)) {
        zh++;
        if (TOPIC.has(t)) topical = true;
      } else if (t.length >= 4) {
        en++;
      }
    }
    if (en >= 1 || zh >= 2 || (zh === 1 && (promptTerms.length === 1 || topical))) {
      total += Math.min(50, 20 + 10 * en + 5 * zh);
    }
  }
  return total;
}

export function matchGlobalSkills(
  prompt: string,
  skills: readonly LocalSkillSummary[],
): LocalSkillSummary[] {
  const mentions = new Set<string>();
  const text = normalize(prompt.slice(0, MAX_PROMPT).replace(ENV, ' '), MAX_PROMPT).replace(
    /(?:^|[\s（(，,])[$/]([a-z0-9][a-z0-9_-]{0,63})(?![a-z0-9_-])/g,
    (_match, slug: string) => {
      mentions.add(slug);
      return ' ';
    },
  );
  const words = termsOf(text, MAX_TERMS);
  const seen = new Set<string>();
  const ranked: { skill: LocalSkillSummary; score: number; index: number }[] = [];
  for (let index = 0; index < skills.length && index < MAX_SKILLS; index++) {
    const skill = skills[index]!;
    if (skill.enabled === false || seen.has(skill.id)) continue;
    seen.add(skill.id);
    const s = score(text, words, mentions, skill);
    if (s > 0) ranked.push({ skill, score: s, index });
  }
  return ranked
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, MAX_RESULTS)
    .map((r) => r.skill);
}
