// Adapted from Orca 1.4.214 src/shared/native-chat/input/composer/
// native-chat-composer-autocomplete.ts and native-chat-picker-triggers.ts.
// MIT, desktop/third-party/orca-LICENSE.txt.
// CJK prose often has no spaces. Keep word-internal @ in emails, package versions and paths literal.
const MENTION_TRIGGER =
  /(?<![^\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}ー，。！？、：；（）【】《》「」『』“”‘’…—])@/gu;
const LAST_WHITESPACE = /\s\S*$/;
const RUN_SCAN_CHUNK = 256;

// Scans back in chunks so a keystroke reads only the trailing whitespace-free run, not the draft.
function runStartBefore(text: string, end: number): number {
  for (let to = end; to > 0; to -= RUN_SCAN_CHUNK) {
    const from = Math.max(0, to - RUN_SCAN_CHUNK);
    const space = LAST_WHITESPACE.exec(text.slice(from, to));
    if (space) {
      return from + space.index + 1;
    }
  }
  return 0;
}

// Later `@`s in the same unspaced run belong to the first one's query, e.g. @assets/图标@2x.
function firstMentionTriggerInRun(text: string, end: number): number {
  MENTION_TRIGGER.lastIndex = runStartBefore(text, end);
  const trigger = MENTION_TRIGGER.exec(text);
  return trigger && trigger.index < end ? trigger.index : -1;
}

const LEADING_SLASH_TRIGGER = /^\/(\S*)$/;

export type Trigger = {
  type: "mention" | "command";
  start: number;
  end: number;
  query: string;
};

export function triggerAt(
  draft: string,
  caret: number,
  end = caret,
  mid = false,
): Trigger | null {
  if (caret !== end || caret <= 0 || caret > draft.length) return null;
  const before = draft.slice(0, caret);
  const slash = before.match(LEADING_SLASH_TRIGGER);
  if (slash) {
    if (slash[1].includes("/")) return null;
    return { type: "command", start: 0, end: caret, query: slash[1] };
  }
  if (mid) {
    const match = before.match(/\s\/([^\s/\\:]*)$/u);
    if (match) {
      const query = match[1] ?? "";
      return {
        type: "command",
        start: caret - query.length - 1,
        end: caret,
        query,
      };
    }
  }

  const start = firstMentionTriggerInRun(before, before.length);
  if (start < 0) return null;
  return { type: "mention", start, end: caret, query: before.slice(start + 1) };
}

export function filterCommands<T extends { name: string; label: string }>(
  commands: readonly T[],
  query: string,
) {
  const search = query.normalize().toLowerCase();
  return commands.filter(
    (item) =>
      item.name.normalize().toLowerCase().includes(search) ||
      item.label.normalize().toLowerCase().includes(search),
  );
}
