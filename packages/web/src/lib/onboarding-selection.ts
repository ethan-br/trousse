import type { DiscoveryResult, DiscoverySource, ScopeId } from "../api";

export interface AdoptionItem {
  key: string;
  kind: "skill";
  sources: DiscoverySource[];
  source: DiscoverySource;
  adopted: boolean;
  selected: boolean;
}

export function groupAdoptionItems(data: DiscoveryResult): AdoptionItem[] {
  const items = new Map<string, AdoptionItem>();
  for (const source of data.skills) {
    const key = `skill:${source.id}`;
    const item = items.get(key);
    if (item) {
      item.sources.push(source);
      if (source.adopted) {
        item.adopted = true;
        item.selected = false;
      }
    } else {
      const adopted = Boolean(source.adopted);
      items.set(key, { key, kind: "skill", sources: [source], source, adopted, selected: !adopted });
    }
  }
  return [...items.values()];
}

export function selectedAdoptionItems(items: readonly AdoptionItem[], scope: ScopeId) {
  return items.filter(item => item.selected && !item.adopted).map(({ kind, source: { id, harness, targetId } }) => ({
    id, kind, harness, targetId, scope,
  }));
}
