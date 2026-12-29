// Adapted from Orca 1.4.214 src/shared/native-chat/input/composer/native-chat-picker-match-rank.ts and native-chat-picker-triggers.ts. MIT, desktop/third-party/orca-LICENSE.txt.
import type { LocalSkillSummary } from "@best/contracts";
import { BookOpen } from "lucide-react";
import type { Command } from "./picker";

export type SlashSkills = {
  rows: readonly LocalSkillSummary[];
  pick(row: LocalSkillSummary): boolean;
};

const norm = (value: string): string => value.normalize("NFC").toLowerCase();
const MAX_RESULTS = 10;

function rank(row: LocalSkillSummary, query: string): number {
  const slug = norm(row.slug);
  const name = norm(row.name);
  if (!query) return 0;
  if (slug === query || name === query) return 1;
  if (slug.startsWith(query) || name.startsWith(query)) return 2;
  if (slug.includes(query) || name.includes(query)) return 3;
  const extra = [norm(row.description), ...row.sources.map(norm)];
  if (extra.some((text) => text.includes(query))) return 4;
  return 0;
}

export function skillCommands(
  skills: SlashSkills | undefined,
  query: string,
): Command[] {
  if (!skills) return [];
  const q = norm(query);
  if (!q) {
    return skills.rows
      .filter((row) => row.enabled !== false)
      .slice(0, MAX_RESULTS)
      .map(toCommand(skills));
  }
  const scored: { row: LocalSkillSummary; score: number; index: number }[] = [];
  skills.rows.forEach((row, index) => {
    if (row.enabled === false) return;
    const score = rank(row, q);
    if (score > 0) scored.push({ row, score, index });
  });
  scored.sort((a, b) => a.score - b.score || a.index - b.index);
  return scored
    .slice(0, MAX_RESULTS)
    .map((entry) => toCommand(skills)(entry.row));
}

function toCommand(skills: SlashSkills): (row: LocalSkillSummary) => Command {
  return (row) => ({
    name: row.slug,
    label: row.name,
    skillId: row.id,
    description: "技能 · /" + row.slug + " · " + row.sources.join("、"),
    icon: BookOpen,
    run: () => {
      skills.pick(row);
    },
  });
}

const SUFFIX = /^[A-Za-z0-9_-]+/u;

export function skillTail(
  draft: string,
  caret: number,
  query: string,
  name: string,
  label: string,
): number {
  const q = norm(query);
  if (!q) return caret;
  const suffix = draft.slice(caret).match(SUFFIX)?.[0] ?? "";
  if (!suffix) return caret;
  const candidate = q + norm(suffix);
  if (!norm(name).includes(candidate) && !norm(label).includes(candidate))
    return caret;
  return caret + suffix.length;
}
