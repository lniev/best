import type { GuideTopic } from '@best/contracts';

export type ConceptRelation = {
  kind: 'parent' | 'prerequisite' | 'child' | 'next' | 'related';
  name: string;
  topic?: GuideTopic;
  ambiguous?: boolean;
};

const norm = (value: string) => value.trim().normalize('NFKC').toLowerCase();

/** Stable unique key; never touches knowledge-model (avoids the import cycle). */
export function conceptKey(topic: GuideTopic): string {
  if (topic.conceptId) return `id:${topic.conceptId}`;
  return ['k', topic.projectId, topic.conversationId, topic.taskId, topic.guideId, topic.step]
    .map((part) => String(part).length + ':' + part)
    .join('|');
}

const matchKeys = (topic: GuideTopic): Set<string> => new Set(conceptNames(topic).map(norm));

/** Display names: official name first, then definition.aliases and sources.name, deduped. */
export function conceptNames(topic: GuideTopic): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [
    topic.concept,
    ...(topic.definition?.aliases ?? []),
    ...(topic.sources?.map((source) => source.name) ?? []),
  ]) {
    const value = raw?.trim();
    if (!value) continue;
    const key = norm(value);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

/** Case-insensitive match against names, aliases, goal, description and category. */
export function conceptMatches(topic: GuideTopic, q: string): boolean {
  const query = norm(q ?? '');
  if (!query) return true;
  const definition = topic.definition;
  const fields = [
    ...conceptNames(topic),
    definition?.learningGoal,
    definition?.description,
    definition?.category,
  ];
  return fields.some((field) => !!field && norm(field).includes(query));
}

export function conceptRelations(topics: GuideTopic[], topic: GuideTopic): ConceptRelation[] {
  const selfKey = conceptKey(topic);
  const selfNames = matchKeys(topic);
  const owners = new Map<string, Set<string>>();
  const byKey = new Map<string, GuideTopic>();
  for (const item of topics) {
    const key = conceptKey(item);
    if (!byKey.has(key)) byKey.set(key, item);
    for (const name of matchKeys(item)) {
      let set = owners.get(name);
      if (!set) owners.set(name, (set = new Set()));
      set.add(key);
    }
  }
  const resolve = (name: string) => {
    const set = owners.get(name);
    const ambiguous = !!set && set.size > 1;
    const [key] = set ?? [];
    return {
      ambiguous,
      target: !ambiguous && key ? byKey.get(key) : undefined,
    };
  };

  const out: ConceptRelation[] = [];
  const emitted = new Set<string>();
  const add = (rel: ConceptRelation) => {
    const id = rel.topic ? conceptKey(rel.topic) : norm(rel.name);
    const slot = `${rel.kind}\u0000${id}`;
    if (emitted.has(slot)) return;
    emitted.add(slot);
    out.push(rel);
  };

  const explicit = (kind: ConceptRelation['kind'], raw: string | undefined) => {
    const name = raw?.trim();
    if (!name) return;
    const nameKey = norm(name);
    const { ambiguous, target } = resolve(nameKey);
    if (target && conceptKey(target) === selfKey) return;
    if (target) add({ kind, name: conceptNames(target)[0] ?? name, topic: target });
    else add({ kind, name, ...(ambiguous ? { ambiguous: true } : {}) });
  };
  topic.definition?.parents?.forEach((n) => explicit('parent', n));
  topic.definition?.prerequisites?.forEach((n) => explicit('prerequisite', n));
  topic.definition?.related?.forEach((n) => explicit('related', n));

  const reverse = (
    kind: ConceptRelation['kind'],
    pick: (item: GuideTopic) => string[] | undefined,
  ) => {
    let count = 0;
    for (const item of topics) {
      if (count >= 10) break;
      const key = conceptKey(item);
      if (key === selfKey) continue;
      const hit = (pick(item) ?? []).find((raw) => {
        const name = raw?.trim();
        if (!name) return false;
        const nameKey = norm(name);
        if (!selfNames.has(nameKey)) return false;
        const { target } = resolve(nameKey);
        return !!target && conceptKey(target) === selfKey;
      });
      if (!hit) continue;
      const name = conceptNames(item)[0] ?? hit.trim();
      const before = out.length;
      add({ kind, name, topic: item });
      if (out.length > before) count += 1;
    }
  };
  reverse('child', (item) => item.definition?.parents);
  reverse('next', (item) => item.definition?.prerequisites);
  reverse('related', (item) => item.definition?.related);
  return out;
}
