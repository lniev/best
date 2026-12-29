import {
  canUpdateChatActivity,
  looksSensitive,
  type ChatActivityEntry,
  type ChatActivityPart,
  type MessageEvent,
  type MessagePart,
} from '@best/contracts';

// Only validated transport data is admitted here. Mutable state belongs to
// one message; snapshots are safe to retain across subsequent updates.
export class MessageReducer {
  private readonly positions = new Map<string, number>();
  private readonly rows: MessagePart[] = [];

  constructor(seed: readonly MessagePart[] = []) {
    for (const part of seed) this.apply({ type: 'part.start', part });
  }

  apply(event: MessageEvent) {
    const id = event.type === 'part.delta' ? event.id : event.part.id;
    const position = this.positions.get(id);
    if (event.type === 'part.start') {
      if (position !== undefined) throw new Error('Duplicate message part');
      this.positions.set(id, this.rows.length);
      this.rows.push(event.part);
      return;
    }
    if (position === undefined) throw new Error('Missing message part');
    const prior = this.rows[position];
    if (event.type === 'part.delta') {
      if ((prior.type !== 'markdown' && prior.type !== 'reasoning') ||
          prior.text.length !== event.from || position !== this.rows.length - 1)
        throw new Error('Stale message delta');
      this.rows[position] = { ...prior, text: prior.text + event.text };
      return;
    }
    const next = event.part;
    if (prior.type !== next.type || prior.sourceSeq !== next.sourceSeq)
      throw new Error('Message part identity changed');
    if ('activity' in prior && prior.activity &&
        (!('activity' in next) || !next.activity || next.activity.id !== prior.activity.id ||
         !canUpdateChatActivity(prior.activity.data, next.activity.data)))
      throw new Error('Invalid activity transition');
    this.rows[position] = next;
  }

  snapshot(): MessagePart[] {
    return this.rows.slice();
  }
}

export function activityPart(activity: ChatActivityPart): MessagePart {
  const { id, data } = activity;
  if (data.kind === 'todo-list') return { id, type: 'todo-list', activity };
  if (data.kind === 'reasoning-summary')
    return { id, type: 'reasoning', text: data.summary, activity };
  const title = data.kind === 'terminal'
    ? { check: '检查', build: '构建', test: '测试' }[data.operation]
    : data.kind === 'mcp' ? data.service + ' · ' + data.name : data.name;
  return { id, type: 'tool', title, status: data.status, activity };
}

type CloudInput = {
  id: string;
  role?: string;
  content: string;
  activities?: readonly ChatActivityEntry[];
  attachmentNames?: readonly string[];
  generatedFiles?: readonly { id: string; name: string; sizeBytes: number }[];
  redacted?: boolean;
};

// History offsets use UTF-16 units like String.slice and the SSE text buffer.
// Build IDs from the original boundary, not the number of subsequent frames.
export function cloudMessageParts(message: CloudInput): MessagePart[] {
  const { id, content } = message;
  if (message.redacted) return [];
  const result = new MessageReducer();
  const add = (part: MessagePart) => result.apply({ type: 'part.start', part });
  message.attachmentNames?.forEach((name, index) =>
    add({ id: id + ':attachment:' + index, type: 'file', name }));
  // A batch of tools at the same text boundary is one expandable group.
  // Keep the gallery after the entire group, deduplicating only there.
  const evidence = new Map<string, string>();
  function flushEvidence() {
    for (const [artifactId, source] of evidence)
      add({ type: 'image', id: source + ':image:' + artifactId, artifactId });
    evidence.clear();
  }
  let start = 0;
  const text = (end: number) => {
    if (end < start || end > content.length || !Number.isInteger(end))
      throw new Error('Invalid message boundary');
    if (start < end) {
      flushEvidence();
      add({ id: id + ':text:' + start, type: 'markdown', text: content.slice(start, end) });
    }
    start = end;
  };
  for (const { offset, part } of message.activities ?? []) {
    text(offset);
    add(activityPart(part));
    if (part.data.kind === 'tool') {
      for (const artifactId of part.data.executionImageIds ?? [])
        if (!evidence.has(artifactId)) evidence.set(artifactId, part.id);
    }
  }
  text(content.length);
  flushEvidence();
  for (const [index, file] of (message.generatedFiles ?? []).entries()) {
    const partId = id + ':file:' + file.id;
    add(/\.html$/i.test(file.name)
      ? { id: partId, type: 'visualization', name: file.name, artifactId: file.id, index }
      : { id: partId, type: 'file', name: file.name, sizeBytes: file.sizeBytes, artifactId: file.id, generated: true });
  }
  return result.snapshot();
}

function basename(name: string) {
  return name.split(/[/\\]/).at(-1) ?? '';
}

// Never stringify a part. Execution payloads, approval values, private
// reasoning, storage IDs and disk locations are not searchable metadata.
export function partSearchText(part: MessagePart): string {
  switch (part.type) {
    case 'markdown': return part.text;
    case 'todo-list': return '';
    case 'file':
    case 'visualization':
    case 'image': return basename(part.name ?? '');
    case 'file_changes': return part.files.map(basename).join('\n');
    case 'tool': return part.activity ? activityPartTitle(part.activity) : '';
    default: return '';
  }
}

function activityPartTitle(activity: ChatActivityPart) {
  const part = activityPart(activity);
  return part.type === 'tool' ? part.title : '';
}

export function partContextText(part: MessagePart): string {
  if (part.type === 'tool') {
    const title = part.activity ? activityPartTitle(part.activity) :
      ({ read: '读取', search: '搜索', command: '命令', edit: '编辑', list: '列出文件', diff: '查看差异' } as Record<string, string>)[part.action ?? ''];
    return (title || '工具') + ' (' + part.status + ')';
  }
  const text = partSearchText(part);
  if (!text || looksSensitive(text)) return '';
  if (part.type === 'markdown') return text;
  const label = part.type === 'file_changes' ? '变更文件' :
    part.type === 'visualization' ? '交互预览' : part.type === 'image' ? '图片' :
      part.type === 'file' && part.generated ? '生成文件' : '附件';
  return label + ' · ' + text;
}

export function findPart(part: MessagePart, query: string) {
  const needle = query.trim().toLowerCase();
  if (!needle) return;
  const text = partSearchText(part);
  const match = text.toLowerCase().indexOf(needle);
  if (match < 0) return;
  let start = Math.max(0, match - 40);
  if (start && /[\uDC00-\uDFFF]/.test(text.charAt(start))) start--;
  return {
    partId: part.id,
    snippet: text.slice(start, start + 180).replace(/[\uD800-\uDBFF]$/, ''),
  };
}

// Older history APIs search the concatenated body. A tool boundary can
// split a keyword, so fall back to the first text part of that match.
export function findInMessage(parts: readonly MessagePart[], query: string) {
  const hits = parts.flatMap((part) => {
    const hit = findPart(part, query);
    return hit ? [hit] : [];
  });
  if (hits.length || !query.trim()) return hits;
  const markdown = parts.filter((part) => part.type === 'markdown');
  if (markdown.length < 2) return hits;
  const text = markdown.map((part) => part.text).join('');
  const index = text.toLowerCase().indexOf(query.trim().toLowerCase());
  if (index < 0) return hits;
  let offset = 0;
  for (const part of markdown) {
    offset += part.text.length;
    if (index < offset) {
      const hit = findPart({ ...part, text }, query);
      if (hit) hits.push(hit);
      break;
    }
  }
  return hits;
}
