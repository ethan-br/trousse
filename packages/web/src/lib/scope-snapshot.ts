import type { Inventory, ScopeId } from "../api";
import type { ScopeManifest } from "@trousse/core";

/** Commit one server write as a single contents + revision snapshot. */
export function applyScopeSnapshot(current: Inventory, scope: ScopeId, manifest: ScopeManifest, revision: string): Inventory {
  return {
    ...current,
    revision,
    scopes: scope === "shared"
      ? { ...current.scopes, shared: manifest }
      : { ...current.scopes, machines: { ...current.scopes.machines, [scope.slice("machine:".length)]: manifest } },
  };
}
