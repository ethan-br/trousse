import type { ScopeId } from "../api";

export function mergeScopeEntry<T extends Record<string, unknown>>(shared?: T, local?: T): T {
  return { ...(shared ?? {}), ...(local ?? {}) } as T;
}
export function scopeBadge(scopeId: ScopeId, id: string, local: Record<string, unknown>, shared: Record<string, unknown>): "Shared" | "Machine Override" | "Machine Only" {
  return scopeId === "shared" || !(id in local) ? "Shared" : id in shared ? "Machine Override" : "Machine Only";
}
