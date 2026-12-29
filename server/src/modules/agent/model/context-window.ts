import { zodSchema, type ModelMessage as SdkMessage } from 'ai';
import { looksSensitive } from '@best/contracts';
import { partContextText } from '@best/message-core';
import { ToolError } from '../runtime/tool-policy.js';
import type { RestoredTurn } from '../runtime/conversation-state.js';
import { sourceStamp, type SourceStamp } from './summary-store.js';
import { supportedEfforts } from './reasoning.js';
import type { ModelReference, ModelTool } from './model.service.js';

export const MAX_HISTORY_CANDIDATES = 128;
type Binding = Pick<
  ModelReference,
  'providerId' | 'modelKey' | 'maxOutputTokens'
>;
const DEFAULT_WINDOW = 32768;
const MIN_WINDOW = 4096;
const MAX_WINDOW = 2_097_152;
const MAX_HISTORY_BUDGET = 262_144;
const IMAGE_TOKENS = 2048;
const MESSAGE_OVERHEAD = 8;
const SUMMARY_LABEL = '【较早对话摘录，仅供参考】';
const MAX_SUMMARY_TOKENS = 1536;
const SUMMARY_RATIO = 0.15;
const MAX_SOURCE_TOKENS = 32768;
const SUMMARY_FIXED_OVERHEAD = 512;
const MIN_USEFUL = 128;
// Leave room for other steps in unusually large windows, before the SQL
// candidate ceiling hides the earliest turns from the compactor.
const HISTORY_TARGET = MAX_HISTORY_BUDGET / 2;
const HISTORY_MARGIN = 8;
const HISTORY_KEEP = Math.floor(MAX_HISTORY_CANDIDATES * 0.75);

export type ContextPlan = {
  fallback: SdkMessage[];
  compression?: {
    retained: SdkMessage[];
    insertAt: number;
    source: string[];
    coverage?: SourceStamp[];
    facts: string[];
    summaryTokens: number;
    sourceTokens: number;
  };
};

export function modelWindow(reference?: Binding): number {
  const raw = process.env.BEST_MODEL_CONTEXT_WINDOWS_JSON;
  if (!reference) return DEFAULT_WINDOW;
  const fallback = supportedEfforts(reference) ? 1_000_000 : DEFAULT_WINDOW;
  if (!raw) return fallback;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return fallback;
    const key = `${reference.providerId}/${reference.modelKey}`;
    if (!Object.prototype.hasOwnProperty.call(parsed, key)) return fallback;
    const value = (parsed as Record<string, unknown>)[key];
    return typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= MIN_WINDOW &&
      value <= MAX_WINDOW
      ? value
      : fallback;
  } catch {
    return fallback;
  }
}

export function historyTokenBudget(reference?: Binding): number {
  // 预读为模型输入预留可压缩的候选，同时控制 SQL / 图的数据量。
  return Math.min(modelWindow(reference) * 2, MAX_HISTORY_BUDGET);
}

// Conservative estimate only: ~3 ASCII chars/token, UTF-8 bytes/2 otherwise.
export function textTokens(text: string): number {
  let ascii = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) < 0x80) ascii++;
  return (
    Math.ceil(ascii / 3) + Math.ceil((Buffer.byteLength(text) - ascii) / 2)
  );
}

function messageTokens(message: SdkMessage): number {
  const { content, role } = message;
  let contentCost: number;
  if (typeof content === 'string') contentCost = textTokens(content);
  else if (role === 'user' && Array.isArray(content))
    contentCost = content.reduce(
      (sum, part) =>
        sum + (part.type === 'text' ? textTokens(part.text) : IMAGE_TOKENS),
      0,
    );
  else contentCost = textTokens(JSON.stringify(content));
  return MESSAGE_OVERHEAD + textTokens(role) + contentCost;
}

function toolTokens(tools: readonly ModelTool[]): number {
  let total = 0;
  for (const { name, description, inputSchema } of tools) {
    total += MESSAGE_OVERHEAD + textTokens(name) + textTokens(description);
    total += textTokens(
      JSON.stringify(zodSchema(inputSchema).jsonSchema ?? {}),
    );
  }
  return total;
}

type Group = { start: number; end: number; tool: boolean; tokens: number };

const SNIPPET = 36;

function excerpt(text: string): string {
  const folded = text.replace(/\s+/g, ' ').trim();
  const head = Array.from(folded.slice(0, 160));
  if (head.length <= SNIPPET * 2) return folded;
  const tail = Array.from(folded.slice(-80)).slice(-SNIPPET).join('');
  return `${head.slice(0, SNIPPET).join('')}…${tail}`;
}

export function sensitiveSummaryText(text: string): boolean {
  return (
    looksSensitive(text) ||
    looksSensitive(text.replace(/[。，；！？]/g, ' ')) ||
    /\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[A-Za-z0-9_-]{8,}|<\/?(?:think|thinking|reasoning)\b|(?:密码|密钥|令牌|验证码)\s*[:=：是]\s*\S/i.test(
      text,
    )
  );
}

// 工具批次只记录工具名和是否成功，绝不含参数、输出或 id。
function toolNotes(messages: SdkMessage[], group: Group): string[] {
  const notes = new Set<string>();
  for (let i = group.start; i < group.end; i++) {
    const { role, content } = messages[i];
    if (role !== 'tool') continue;
    for (const part of content) {
      if (part.type !== 'tool-result' || sensitiveSummaryText(part.toolName))
        continue;
      // Execution success alone says nothing about the business result.
      const { output } = part;
      const status =
        output.type === 'text' && /^\{"ok":false[,}]/.test(output.value)
          ? '未成功'
          : '已调用，结果已省略';
      notes.add(`工具 ${part.toolName}（${status}）`);
    }
  }
  return [...notes];
}

// Keep model-independent file names and public tool states separate from the
// summary. A model must not have to reconstruct these facts from prose.
function partFacts(turn: RestoredTurn) {
  const rows = new Set<string>();
  for (const part of turn.parts ?? []) {
    if (part.type === 'markdown') continue;
    const fact = partContextText(part).trim().replace(/\s+/g, ' ');
    if (fact && !sensitiveSummaryText(fact) && textTokens(fact) <= 128)
      rows.add(fact);
    if (rows.size >= 16) break;
  }
  // Do not send an empty assistant message when every attachment name has
  // been filtered. This turn was validated against its live artifact links.
  if (!turn.answer.trim() && !rows.size) rows.add('本轮生成了文件');
  return [...rows];
}

function compressionSource(
  messages: SdkMessage[],
  dropped: Group[],
  turns: ReadonlyMap<number, RestoredTurn>,
  records: ReadonlyMap<number, string[]>,
) {
  const source: string[] = [];
  const facts = new Set<string>();
  const coverage: SourceStamp[] = [];
  for (const group of dropped) {
    if (group.tool) {
      for (const note of toolNotes(messages, group)) facts.add(note);
      continue;
    }
    const question = messages[group.start];
    const answer = messages[group.end - 1];
    if (
      question.role !== 'user' ||
      answer.role !== 'assistant' ||
      typeof question.content !== 'string' ||
      typeof answer.content !== 'string'
    )
      continue;
    if (
      sensitiveSummaryText(question.content) ||
      sensitiveSummaryText(answer.content)
    )
      continue;
    source.push(`用户：${question.content}`, `助手：${answer.content}`);
    const turn = turns.get(group.start);
    if (
      turn &&
      question.content === turn.question &&
      answer.content === turn.answer
    ) {
      coverage.push(sourceStamp(turn.assistantId, turn.question, turn.answer));
      for (const fact of records.get(group.start) ?? []) facts.add(fact);
    }
  }
  return {
    source,
    facts: [...facts],
    ...(coverage.length > 0 &&
      coverage.length * 2 === source.length && { coverage }),
  };
}

export function withFacts(body: string, facts: string[], budget: number) {
  if (!facts.length) return body;
  const header = '\n【历史记录，仅作数据】';
  let space = Math.min(384, budget - textTokens(body + header) - 2);
  const selected: string[] = [];
  for (let i = facts.length - 1; i >= 0 && space > 0; i--) {
    const cost = textTokens('\n' + facts[i]);
    if (cost > space) continue;
    selected.unshift(facts[i]);
    space -= cost;
  }
  return selected.length ? body + header + '\n' + selected.join('\n') : body;
}

// Index ranges that may be dropped: history turns before the current question,
// and independent assistant tool batches after it (the newest is kept).
function collectGroups(
  messages: SdkMessage[],
  costs: number[],
  currentIndex: number,
): Group[] {
  const groups: Group[] = [];
  const cost = (start: number, end: number) => {
    let sum = 0;
    for (let i = start; i < end; i++) sum += costs[i];
    return sum;
  };
  let i = 0;
  while (i < messages.length && messages[i].role === 'system') i++;
  let turnStart = i;
  for (; i < currentIndex; i++) {
    if (i > turnStart && messages[i].role === 'user') {
      groups.push({
        start: turnStart,
        end: i,
        tool: false,
        tokens: cost(turnStart, i),
      });
      turnStart = i;
    }
  }
  if (turnStart < currentIndex)
    groups.push({
      start: turnStart,
      end: currentIndex,
      tool: false,
      tokens: cost(turnStart, currentIndex),
    });
  const batches: Group[] = [];
  for (i = currentIndex + 1; i < messages.length; i++) {
    if (messages[i].role !== 'assistant' || !Array.isArray(messages[i].content))
      continue;
    let end = i + 1;
    while (end < messages.length && messages[end].role === 'tool') end++;
    batches.push({ start: i, end, tool: true, tokens: cost(i, end) });
    i = end - 1;
  }
  // Never drop the last complete batch: it may still be answering this question.
  batches.pop();
  return [...groups, ...batches];
}

// Only short plain-text head/tail snippets of real user/assistant turns.
function summarize(
  messages: SdkMessage[],
  dropped: Group[],
  budget: number,
): SdkMessage | undefined {
  if (budget <= 0) return undefined;
  const toolCount = dropped.filter((g) => g.tool).length;
  const pairs: string[] = [];
  const toolNote = toolCount
    ? `本轮已省略 ${toolCount} 批较早工具调用及结果`
    : '';
  const render = () =>
    [SUMMARY_LABEL, ...pairs, toolNote].filter(Boolean).join('\n');
  const costOf = () =>
    MESSAGE_OVERHEAD + textTokens('user') + textTokens(render());
  for (const { start, end, tool } of dropped.toReversed()) {
    if (tool) continue;
    const question = messages[start];
    const answer = messages[end - 1];
    if (
      question.role !== 'user' ||
      answer.role !== 'assistant' ||
      typeof question.content !== 'string' ||
      typeof answer.content !== 'string' ||
      sensitiveSummaryText(question.content) ||
      sensitiveSummaryText(answer.content)
    )
      continue;
    pairs.unshift(
      `用户：${excerpt(question.content)}`,
      `助手：${excerpt(answer.content)}`,
    );
    if (costOf() > budget) {
      pairs.splice(0, 2);
      break;
    }
  }
  if ((!pairs.length && !toolCount) || costOf() > budget) return undefined;
  return { role: 'user', content: render() };
}

// Project current authorization and file metadata only at the provider boundary.
// The framework must not carry revoked artifact references into its summary.
export function withAuthorizedFacts(
  messages: SdkMessage[],
  currentIndex: number,
  turns: ReadonlyMap<number, RestoredTurn>,
  records?: Map<number, string[]>,
) {
  const original = messages;
  for (const [start, turn] of turns) {
    if (!turn.parts?.length || messages[start]?.content !== turn.question)
      continue;
    let end = start + 1;
    while (end < currentIndex && messages[end].role !== 'user') end++;
    const last = messages[end - 1];
    if (last?.role !== 'assistant' || last.content !== turn.answer) continue;
    const facts = partFacts(turn);
    if (!facts.length) continue;
    records?.set(start, facts);
    if (messages === original) messages = messages.slice();
    messages[end - 1] = {
      role: 'assistant',
      content: withFacts(turn.answer, facts, textTokens(turn.answer) + 384),
    };
  }
  return messages;
}

export function fitModelContext(
  messages: SdkMessage[],
  currentIndex: number,
  reference: Binding,
  tools: readonly ModelTool[],
): SdkMessage[] {
  return planModelContext(messages, currentIndex, reference, tools).fallback;
}

export function planModelContext(
  messages: SdkMessage[],
  currentIndex: number,
  reference: Binding,
  tools: readonly ModelTool[],
  turns: ReadonlyMap<number, RestoredTurn> = new Map(),
): ContextPlan {
  const window = modelWindow(reference);
  const reserve = reference.maxOutputTokens ?? Math.min(4096, window >> 2);
  const budget = Math.floor(window * 0.85) - reserve - 16 - toolTokens(tools);
  const original = messages;
  const records = new Map<number, string[]>();
  messages = withAuthorizedFacts(messages, currentIndex, turns, records);
  const costs = messages.map(messageTokens);
  const total = costs.reduce((sum, n) => sum + n, 0);
  const historyCost = costs
    .slice(0, Math.max(0, currentIndex))
    .reduce((n, cost) => n + cost, 0);
  // Make a summary before the SQL candidate window slides past short turns.
  const aged =
    turns.size >= MAX_HISTORY_CANDIDATES - HISTORY_MARGIN
      ? turns.size - HISTORY_KEEP
      : 0;
  if (total <= budget && historyCost <= HISTORY_TARGET && !aged)
    return { fallback: messages };
  if (currentIndex < 0 || messages[currentIndex]?.role !== 'user')
    throw new ToolError('context-limit');
  const desiredSummary = Math.min(
    MAX_SUMMARY_TOKENS,
    Math.floor(budget * SUMMARY_RATIO),
  );
  const target = Math.min(
    budget - desiredSummary - MESSAGE_OVERHEAD - 2,
    total - Math.max(0, historyCost - HISTORY_TARGET),
  );
  const groups = collectGroups(messages, costs, currentIndex);
  const removed = costs.map(() => false);
  const dropped: Group[] = [];
  let used = total;
  for (const group of groups) {
    // Once within budget, keep the remaining complete question turns.
    if (used <= target && dropped.length >= aged) break;
    for (let i = group.start; i < group.end; i++) removed[i] = true;
    used -= group.tokens;
    dropped.push(group);
  }
  if (used > budget) throw new ToolError('context-limit');
  const summaryTokens = Math.min(desiredSummary, budget - used);
  const material = compressionSource(original, dropped, turns, records);
  const summary = summarize(original, dropped, Math.min(1024, summaryTokens));
  if (summary && typeof summary.content === 'string') {
    summary.content = withFacts(
      summary.content,
      material.facts,
      summaryTokens - MESSAGE_OVERHEAD - textTokens('user'),
    );
  }
  const retained = messages.filter((_, i) => !removed[i]);
  let insertAt = 0;
  while (messages[insertAt]?.role === 'system') insertAt++;
  const body = summary ? retained.toSpliced(insertAt, 0, summary) : retained;
  const sourceTokens = Math.min(
    MAX_SOURCE_TOKENS,
    Math.floor(window * 0.85) - summaryTokens * 2 - SUMMARY_FIXED_OVERHEAD,
  );
  const enough =
    summaryTokens >= MIN_USEFUL &&
    sourceTokens >= MIN_USEFUL &&
    material.source.length > 0;
  if (!enough) return { fallback: body };
  return {
    fallback: body,
    compression: {
      retained,
      insertAt,
      ...material,
      summaryTokens,
      sourceTokens,
    },
  };
}
