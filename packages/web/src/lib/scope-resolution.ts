import type { ScopeId } from "../api";

const REMOTE_ONLY = ["url", "headers", "header_refs", "bearer_env", "oauth"] as const;
const STDIO_ONLY = ["command", "args", "cwd", "env", "env_refs"] as const;
type RecordValue = Record<string, unknown>;
type Transport = "stdio" | "streamable-http" | "sse";
const mode = (transport: Transport): "stdio" | "remote" => transport === "stdio" ? "stdio" : "remote";
function inferTransport(value: RecordValue, inherited?: Transport): Transport | undefined {
  if (value.transport === "stdio" || value.transport === "streamable-http" || value.transport === "sse") return value.transport;
  if (value.url !== undefined) return inherited !== undefined && inherited !== "stdio" ? inherited : "streamable-http";
  if (value.command !== undefined) return "stdio";
  return undefined;
}
function mergeEntryFields(shared: RecordValue, local: RecordValue): RecordValue {
  const result: RecordValue = {};
  const sources: Record<string, "shared" | "local"> = {};
  let transport: Transport | undefined;
  for (const [source, value] of [["shared", shared], ["local", local]] as const) {
    const next = inferTransport(value, transport);
    if (next !== undefined) {
      if (transport !== undefined && mode(transport) !== mode(next)) {
        for (const field of next === "stdio" ? REMOTE_ONLY : STDIO_ONLY) {
          if (sources[field] !== undefined && sources[field] !== source) { delete result[field]; delete sources[field]; }
        }
        result.transport = next;
        sources.transport = source;
      }
      transport = next;
    }
    for (const [field, fieldValue] of Object.entries(value)) {
      if (field === "overrides" || fieldValue === undefined) continue;
      result[field] = fieldValue;
      sources[field] = source;
    }
  }

  const overrides: Record<string, RecordValue> = {};
  const overrideSources: Record<string, "shared" | "local"> = {};
  const adapterTransports: Record<string, Transport> = {};
  let baseTransport: Transport | undefined;
  for (const [source, value] of [["shared", shared], ["local", local]] as const) {
    const nextBase = inferTransport(value, baseTransport);
    if (nextBase !== undefined) baseTransport = nextBase;
    const layerOverrides = value.overrides as Record<string, RecordValue> | undefined;
    if (!layerOverrides) continue;
    for (const [adapter, fragment] of Object.entries(layerOverrides)) {
      const target = (overrides[adapter] ??= {});
      const inherited = adapterTransports[adapter] ?? baseTransport;
      const next = inferTransport(fragment, inherited);
      if (next !== undefined) {
        if (inherited !== undefined) {
          for (const field of next === "stdio" ? REMOTE_ONLY : STDIO_ONLY) {
            const key = `overrides.${adapter}.${field}`;
            if (overrideSources[key] !== undefined && overrideSources[key] !== source) { delete target[field]; delete overrideSources[key]; }
          }
          if (mode(inherited) !== mode(next)) {
            target.transport = next;
            overrideSources[`overrides.${adapter}.transport`] = source;
          }
        }
        adapterTransports[adapter] = next;
      }
      for (const [field, fieldValue] of Object.entries(fragment)) {
        if (fieldValue === undefined) continue;
        target[field] = fieldValue;
        overrideSources[`overrides.${adapter}.${field}`] = source;
      }
      overrideSources[`overrides.${adapter}`] = source;
    }
  }
  for (const [adapter, target] of Object.entries(overrides)) {
    const adapterTransport = adapterTransports[adapter];
    if (adapterTransport !== undefined && target.transport === undefined && adapterTransport !== baseTransport) target.transport = adapterTransport;
  }
  if (Object.keys(overrides).length) result.overrides = overrides;
  return result;
}

export function mergeScopeEntry<T extends Record<string, unknown>>(shared?: T, local?: T): T {
  return mergeEntryFields((shared ?? {}) as RecordValue, (local ?? {}) as RecordValue) as T;
}
export function scopeBadge(scopeId: ScopeId, id: string, local: Record<string, unknown>, shared: Record<string, unknown>): "Shared" | "Machine Override" | "Machine Only" {
  return scopeId === "shared" || !(id in local) ? "Shared" : id in shared ? "Machine Override" : "Machine Only";
}
