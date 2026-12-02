import type { McpConfig } from "@trousse/core";

export function initialSkillEnabled(machineEnabled?: boolean, inheritedEnabled?: boolean): boolean {
  return machineEnabled ?? inheritedEnabled ?? true;
}

export function seedMcpDraft(value: McpConfig | undefined, inherited: McpConfig | undefined, machineScoped: boolean): McpConfig {
  if (machineScoped && inherited) return value ? structuredClone(value) : {};
  return value ? structuredClone(value) : { transport: "stdio", command: "", args: [], targets: ["claude-code", "codex", "cursor", "opencode", "antigravity"], auth: "none" };
}

export function clearMcpTransportFields(draft: McpConfig, target: string): McpConfig {
  const next = { ...draft } as Record<string, unknown>;
  const fields = target === "stdio"
    ? ["url", "headers", "header_refs", "oauth", "bearer_env"]
    : ["command", "args", "env", "env_refs", "cwd"];
  for (const field of fields) delete next[field];
  return next as McpConfig;
}

export function clearGuidedTransportBuffers<T extends { env: string; headers: string; header_refs: string }>(buffers: T, target: string): T {
  return target === "stdio"
    ? { ...buffers, headers: "", header_refs: "" }
    : { ...buffers, env: "" };
}
