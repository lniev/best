import { matchGlobalSkills, type LocalSkillSummary } from "@best/contracts";

export type DraftChoice = {
  owner: string;
  manual?: LocalSkillSummary;
  skip?: true;
};

export type DraftFields = {
  skill?: { id: string; revision: string };
  skipAutoSkills?: true;
};

export type DraftResult = {
  rows: LocalSkillSummary[];
  manual: LocalSkillSummary | undefined;
  stale: boolean;
  skipped: boolean;
  automatic: LocalSkillSummary | undefined;
  suggestions: LocalSkillSummary[];
  fields: DraftFields;
};

const sameSkill = (a: LocalSkillSummary, b: LocalSkillSummary): boolean =>
  a.id === b.id && a.revision === b.revision;

export function draftSkills(
  owner: string | undefined,
  draft: string,
  rows: readonly LocalSkillSummary[],
  choice?: DraftChoice,
): DraftResult {
  const own =
    owner !== undefined && choice !== undefined && choice.owner === owner
      ? choice
      : undefined;
  const enabled =
    owner === undefined ? [] : rows.filter((r) => r.enabled !== false);
  const manual = own?.manual;
  const stale =
    manual !== undefined && !enabled.some((r) => sameSkill(r, manual));
  const skipped = manual === undefined && own?.skip === true;
  const draftTrimmed = draft.trim();
  const canMatch = !!owner && !skipped && !manual && !!draftTrimmed;
  let automatic: LocalSkillSummary | undefined;
  let suggestions: LocalSkillSummary[] = [];

  if (canMatch) {
    const autoPool = enabled.filter((r) => r.autoTrigger === true);
    const autoMatches = matchGlobalSkills(draftTrimmed, autoPool);
    automatic = autoMatches[0];
    const allMatches = matchGlobalSkills(draftTrimmed, enabled);
    suggestions = allMatches
      .filter((row) => row.id !== automatic?.id)
      .slice(0, automatic ? 2 : 3);
  }

  const fields: DraftFields = manual
    ? { skill: { id: manual.id, revision: manual.revision } }
    : skipped
      ? { skipAutoSkills: true }
      : {};

  return {
    rows: enabled,
    manual,
    stale,
    skipped,
    automatic,
    suggestions,
    fields,
  };
}
