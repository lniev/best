// Ported from Orca 1.4.214 src/renderer/src/lib/agent-catalog/agent-picker-search.ts.
// MIT, see desktop/third-party/orca-LICENSE.txt.
import type { DesktopAgentId } from "@best/desktop-sdk";

const aliases: Record<DesktopAgentId, string[]> = {
  cloud: ["云端", "平台"],
  "best-local": ["本机", "本地"],
  claude: ["anthropic"],
  codex: ["openai"],
  acp: ["自定义"],
  gemini: ["google", "acp"],
  qwen: ["通义", "千问", "qwen-code", "acp"],
  kiro: ["kiro-cli", "acp"],
  kimi: ["月之暗面", "acp"],
  dsh: ["深度求索", "dsh-tui", "dst", "acp"],
};

type AgentCatalogEntry = { id: DesktopAgentId; name: string };
const NO_MATCH = Number.POSITIVE_INFINITY;
const AGENT_PICKER_QUERY_MAX_BYTES = 2 * 1024;

export function searchAgentPickerEntries<T extends AgentCatalogEntry>(
  agents: readonly T[],
  rawQuery: string,
): T[] {
  const query = getAgentPickerSearchQuery(rawQuery);
  if (query === null) {
    return [];
  }
  if (!query) {
    return [...agents];
  }

  const matches: { agent: T; score: number; index: number }[] = [];
  agents.forEach((agent, index) => {
    const score = scoreAgent(agent, query);
    if (score !== NO_MATCH) {
      matches.push({ agent, score, index });
    }
  });

  matches.sort((a, b) => a.score - b.score || a.index - b.index);
  return matches.map((m) => m.agent);
}

function scoreAgent(agent: AgentCatalogEntry, query: string): number {
  const command = agent.id === "kiro" ? "kiro-cli" : agent.id;
  if (normalizeSearchText(command) === query) {
    return -1;
  }
  return Math.min(
    scoreCandidate(query, agent.name, 0),
    scoreCandidate(query, agent.id, 600, 1),
    scoreCandidate(query, command, 650, 2),
    ...aliases[agent.id].map((alias) => scoreCandidate(query, alias, 650, 2)),
  );
}

function scoreCandidate(
  query: string,
  rawCandidate: string,
  baseScore: number,
  exactScore = baseScore,
): number {
  const candidate = normalizeSearchText(rawCandidate);
  if (!candidate) {
    return NO_MATCH;
  }

  if (candidate === query) {
    return exactScore;
  }
  if (candidate.startsWith(query)) {
    return baseScore + 10;
  }

  const substringIndex = candidate.indexOf(query);
  if (substringIndex !== -1) {
    return baseScore + 100 + substringIndex;
  }

  const acronymScore = scoreAcronymQuery(query, rawCandidate);
  if (acronymScore !== NO_MATCH) {
    return baseScore + 220 + acronymScore;
  }

  const fuzzyScore = scoreFuzzyQuery(query, candidate);
  if (fuzzyScore !== NO_MATCH) {
    return baseScore + 400 + fuzzyScore;
  }

  return NO_MATCH;
}

function scoreAcronymQuery(query: string, rawCandidate: string): number {
  const acronym = buildAcronym(rawCandidate);
  if (!acronym) {
    return NO_MATCH;
  }
  if (acronym === query) {
    return 0;
  }
  if (acronym.startsWith(query)) {
    return 10;
  }
  return scoreFuzzyQuery(query, acronym);
}

function buildAcronym(value: string): string {
  const chars: string[] = [];
  let previous = "";

  for (const char of value) {
    if (!/[a-z0-9]/i.test(char)) {
      previous = char;
      continue;
    }

    if (
      chars.length === 0 ||
      !/[a-z0-9]/i.test(previous) ||
      (/[a-z]/.test(previous) && /[A-Z]/.test(char))
    ) {
      chars.push(char.toLowerCase());
    }
    previous = char;
  }

  return chars.join("");
}

function scoreFuzzyQuery(query: string, candidate: string): number {
  let queryIndex = 0;
  let score = 0;
  let lastMatchIndex = -1;

  for (
    let candidateIndex = 0;
    candidateIndex < candidate.length && queryIndex < query.length;
    candidateIndex++
  ) {
    if (candidate[candidateIndex] !== query[queryIndex]) {
      continue;
    }

    const gap =
      lastMatchIndex === -1
        ? candidateIndex
        : candidateIndex - lastMatchIndex - 1;
    score += gap;
    if (isBoundary(candidate, candidateIndex)) {
      score -= 4;
    }
    lastMatchIndex = candidateIndex;
    queryIndex++;
  }

  if (queryIndex < query.length) {
    return NO_MATCH;
  }

  return score;
}

function isBoundary(value: string, index: number): boolean {
  if (index === 0) {
    return true;
  }
  return (
    value[index - 1] === " " ||
    value[index - 1] === "-" ||
    value[index - 1] === "_"
  );
}

function normalizeSearchText(value: string): string {
  return value.trim().replace(/\s+/gu, " ").toLowerCase();
}

function getAgentPickerSearchQuery(rawQuery: string): string | null {
  if (
    rawQuery.length > AGENT_PICKER_QUERY_MAX_BYTES ||
    new TextEncoder().encode(rawQuery).length > AGENT_PICKER_QUERY_MAX_BYTES
  )
    return null;
  return normalizeSearchText(rawQuery);
}
