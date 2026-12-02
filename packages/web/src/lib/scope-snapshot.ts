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

/** A write response is safe to apply only if no inventory snapshot superseded it. */
export function canApplyWriteSnapshot(writeGeneration: number, currentGeneration: number): boolean {
  return writeGeneration === currentGeneration;
}
