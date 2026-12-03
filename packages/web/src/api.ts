import { Schema } from "effect";
import { ADAPTER_IDS as CORE_ADAPTER_IDS, McpConfig as McpConfigSchema } from "../../core/src/schema";
import type { AdapterId, AuthMode, McpConfig, ScopeManifest, SkillConfig } from "@trousse/core";

export type ScopeId = "shared" | `machine:${string}`;
export const ADAPTER_IDS = CORE_ADAPTER_IDS;
export const ADAPTER_NAMES: Record<AdapterId, string> = { "claude-code": "Claude Code", codex: "Codex", cursor: "Cursor", grok: "Grok Build", opencode: "OpenCode", antigravity: "Antigravity" };
export interface MachineSummary { id: string; name: string; kind?: "local" | "scope" | "peer"; online: boolean; drifted: boolean; lastSeen?: string }
export interface EffectiveSummary { skills: Readonly<Record<string, { enabled: boolean; targets: readonly AdapterId[] }>>; mcps: Readonly<Record<string, { enabled: boolean; targets: readonly AdapterId[] }>> }
export interface DoctorSummary { errors: number; warnings: number; notices?: number }
export interface Inventory {
  mode: "folder" | "hub"; localMachine: string; targetMachineId?: string; revision: string; vaultRevision: string;
  vaultUnlocked: boolean; machines: readonly MachineSummary[];
  scopes: { shared: ScopeManifest; machines: Readonly<Record<string, ScopeManifest>> };
  effective: Readonly<Record<string, EffectiveSummary>>; targets: Readonly<Record<string, TargetMapping>>;
  doctorSummary: DoctorSummary; onboardingNeeded: boolean; onboardingWorkspace?: string; adoptionMachine?: string;
}
export interface SyncOverview {
  role?: "local" | "hub";
  mode: "folder" | "hub";
  machineId?: string;
  storePath?: string;
  cachePath?: string;
  folderPath?: string;
  hubUrl?: string;
  credentialsStored?: boolean;
  credentialsFilePresent?: boolean;
  allowInsecureRemote?: boolean;
  daemonRunning?: boolean;
  restartRequired?: boolean;
  uiRestartRequired?: boolean;
  connectionState?: "connected" | "connecting" | "disconnected" | "active" | "stopped" | "unknown";
  runtimeMode?: "folder" | "hub";
  configurable?: boolean;
  settingsSaved?: boolean;
  staleCredentials?: boolean;
}
export interface AuthState { authenticated: boolean; mode?: "local" | "hub"; csrfToken?: string }
export interface ApiErrorBody { error?: string; message?: string; code?: string; [key: string]: unknown }
export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string, readonly details?: unknown) { super(message); this.name = "ApiError"; }
}
export interface PlanChange { kind: "add" | "update" | "remove" | "conflict" | string; itemId: string; itemType?: "skill" | "mcp"; adapter?: AdapterId; path?: string; reason?: string; diff?: string; beforePreview?: string; afterPreview?: string; changedFields?: readonly string[] }
export interface PlanResult { planDigest: string; revision: string; machineId?: string; changes: readonly PlanChange[]; warnings: readonly { message: string; code?: string }[]; conflicts: readonly { itemId: string; message: string }[] }
export interface ApplicationRecord { id: string; machineId?: string; appliedAt: string; planDigest?: string; summary?: string; canRollback?: boolean; status?: "prepared" | "applied" | "rolling-back" | "rolled-back" }
export interface VaultStatus { unlocked: boolean; revision: string; recoveryHint?: string; secrets: readonly { name: string }[]; oauth: readonly { mcpId: string; connected: boolean; mode?: string; expiresAt?: string }[] }
export interface DiscoverySource { id: string; name: string; harness: AdapterId; targetId?: string; path: string; adopted?: boolean }
export interface DiscoveryResult { harnesses: readonly { id: AdapterId; name: string; targetId?: string; path?: string; available: boolean }[]; skills: readonly DiscoverySource[]; mcps: readonly DiscoverySource[] }
export interface TargetMapping { id: string; adapter: AdapterId; config: string; skills: string; label?: string }
export interface EffectiveConfig {
  machineId: string;
  skills: Readonly<Record<string, { id: string; enabled: boolean; config: Readonly<Record<string, unknown>>; sources: Readonly<Record<string, string>> }>>;
  mcps: Readonly<Record<string, { id: string; enabled: boolean; config: Readonly<Record<string, unknown>>; sources: Readonly<Record<string, string>> }>>;
}
export interface AdoptionResult { adopted: readonly string[]; skipped: readonly string[] }

let csrfToken: string | undefined;
export const setCsrfToken = (token: string | undefined): void => { csrfToken = token; };
let authPromise: Promise<AuthState> | undefined;
export const getAuthState = (): Promise<AuthState> => {
  if (!authPromise) authPromise = request<AuthState>("/api/auth/me").then(state => { if(state.csrfToken)setCsrfToken(state.csrfToken);else if(!state.authenticated)setCsrfToken(undefined); return state; }).finally(() => { authPromise = undefined; });
  return authPromise;
};

async function request<T>(path: string, init: RequestInit = {}, retryCsrf = true, asBlob = false): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has("content-type")) headers.set("content-type", "application/json");
  if (init.method && !["GET", "HEAD", "OPTIONS"].includes(init.method.toUpperCase()) && csrfToken) headers.set("x-csrf-token", csrfToken);
  let response: Response;
  try { response = await fetch(path, { ...init, headers, credentials: "same-origin" }); }
  catch (error) { throw new ApiError(error instanceof Error ? error.message : "The server could not be reached.", 0, "network_error"); }
  const responseCsrf = response.headers.get("x-trousse-csrf");
  if (responseCsrf) setCsrfToken(responseCsrf);
  if (response.status === 401) setCsrfToken(undefined);
  if (response.ok && asBlob) return await response.blob() as T;
  const text = await response.text();
  let data: unknown;
  try { data = text ? JSON.parse(text) as unknown : undefined; } catch { data = text; }
  if (!response.ok) {
    const body = typeof data === "object" && data !== null ? data as ApiErrorBody : undefined;
    if ((response.status === 401 || response.status === 403) && body?.code?.toLowerCase().includes("csrf")) { setCsrfToken(undefined); if(retryCsrf&&path!=="/api/auth/me"){await getAuthState();return await request<T>(path,init,false);} }
    if(response.status===401){const browser=globalThis as typeof globalThis&{dispatchEvent?:(event:unknown)=>boolean;Event?:new(type:string)=>unknown};if(browser.dispatchEvent&&browser.Event)browser.dispatchEvent(new browser.Event("trousse:auth-expired"));}
    throw new ApiError(body?.message ?? body?.error ?? `Request failed (${response.status}).`, response.status, body?.code, data);
  }
  return data as T;
}
const get = <T>(path: string): Promise<T> => request<T>(path);
const post = <T>(path: string, body?: unknown): Promise<T> => request<T>(path, { method: "POST", ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const put = <T>(path: string, body: unknown): Promise<T> => request<T>(path, { method: "PUT", body: JSON.stringify(body) });
const del = <T>(path: string): Promise<T> => request<T>(path, { method: "DELETE" });
const segment = (value: string): string => encodeURIComponent(value);
const query = (key: string, value?: string): string => value ? `?${key}=${encodeURIComponent(value)}` : "";

export const api = {
  auth: {
    me: (): Promise<AuthState> => getAuthState(),
    login: async (passphrase: string): Promise<AuthState> => { const state = await post<AuthState>("/api/auth/login", { passphrase }); if(state.csrfToken)setCsrfToken(state.csrfToken); authPromise = undefined; return state; },
    logout: async (): Promise<void> => { await post<void>("/api/auth/logout"); setCsrfToken(undefined); authPromise = undefined; const browser=globalThis as typeof globalThis&{dispatchEvent?:(event:unknown)=>boolean;Event?:new(type:string)=>unknown};if(browser.dispatchEvent&&browser.Event)browser.dispatchEvent(new browser.Event("trousse:auth-logout")); },
  },
  inventory: (): Promise<Inventory> => get("/api/inventory"),
  saveScope: (scope: ScopeId, manifest: ScopeManifest, expectedRevision: string): Promise<{ revision: string }> => put(`/api/scopes/${segment(scope)}`, { manifest, expectedRevision }),
  skill: (scope: ScopeId, id: string): Promise<{ skillMd: string; files: readonly string[] }> => get(`/api/skills/${segment(scope)}/${segment(id)}`),
  saveSkill: (scope: ScopeId, id: string, spec: SkillConfig, markdown: string, expectedRevision: string): Promise<{ revision: string }> => put(`/api/scopes/${segment(scope)}/skills/${segment(id)}`, { spec, markdown, expectedRevision }),
  resetOverride: (scope: ScopeId, kind: "skill" | "mcp", id: string, expectedRevision: string): Promise<{ revision: string }> => put(`/api/scopes/${segment(scope)}/${kind === "skill" ? "skills" : "mcps"}/${segment(id)}/reset`, { expectedRevision }),
  importSkillFolder: (body: { scope: ScopeId; path: string; id?: string }): Promise<unknown> => post("/api/skills/import-folder", body),
  exportBundle: (options: { includeMachines?: boolean } = {}): Promise<Blob> => request<Blob>(`/api/bundle/export${options.includeMachines === false ? "?includeMachines=false" : ""}`, {}, true, true),
  importBundle: (body: unknown): Promise<unknown> => post("/api/bundle/import", body),
  plan: (machineId?: string): Promise<PlanResult> => post("/api/plan", machineId ? { machineId } : {}),
  effective: (machineId?: string): Promise<EffectiveConfig> => get(`/api/effective${query("machineId", machineId)}`),
  validateMcp(value: unknown): McpConfig { return Schema.decodeUnknownSync(McpConfigSchema, { onExcessProperty: "error" })(value); },
  apply: (expectedPlanDigest: string, options: { machineId?: string; force?: boolean } = {}): Promise<ApplicationRecord> => post("/api/apply", { ...options, expectedPlanDigest }),
  history: (machineId?: string): Promise<{ applications: readonly ApplicationRecord[] }> => get(`/api/history${query("machineId", machineId)}`),
  rollback: (applicationId: string, machineId?: string): Promise<unknown> => post("/api/rollback", { applicationId, ...(machineId ? { machineId } : {}) }),
  discover: (): Promise<DiscoveryResult> => post("/api/discover"),
  adopt: (items: readonly { id: string; kind: "skill" | "mcp"; harness: AdapterId; targetId?: string; scope: ScopeId }[]): Promise<AdoptionResult> => post("/api/adopt", { items }),
  doctor: (machineId?: string): Promise<{ diagnostics: readonly Diagnostic[]; proxy?: { running: boolean; port?: number } }> => get(`/api/doctor${query("machineId", machineId)}`),
  verify: (machineId?: string): Promise<{ ok: boolean; checked: number; diagnostics: readonly Diagnostic[]; results: readonly { targetId: string; status: "verified" | "failed" | "skipped"; message: string }[] }> => post("/api/verify", machineId ? { machineId } : {}),
  targets: {
    refresh: (): Promise<{ added: readonly TargetMapping[] }> => post("/api/targets/refresh"),
    remap: (targetId: string, paths: { config?: string; skills?: string }, expectedMapping: Pick<TargetMapping, "config" | "skills" | "adapter">): Promise<{ targetId: string; remapped: true }> => put(`/api/targets/${segment(targetId)}`, { ...paths, expectedMapping }),
  },
  machines: {
    addScope: (id: string, displayName: string, expectedRevision: string): Promise<{ revision: string }> => post("/api/machines", { id, displayName, expectedRevision }),
    renameScope: (id: string, displayName: string, expectedRevision: string): Promise<{ revision: string }> => put(`/api/machines/${segment(id)}/name`, { displayName, expectedRevision }),
  },
  vault: {
    status: (): Promise<VaultStatus> => get("/api/vault/status"),
    setSecret: (name: string, value: string): Promise<{ name: string }> => post("/api/vault/secrets", { name, value }),
    deleteSecret: (name: string): Promise<void> => del(`/api/vault/secrets/${segment(name)}`),
    authenticateMcp: (id: string): Promise<{ mode: "oauth" | "native-fallback"; url?: string; instructions?: string }> => post(`/api/auth/mcp/${segment(id)}`),
  },
  hub: {
    invite: (machineId: string): Promise<{ token: string; expiresAt: string; hubUrl: string }> => post("/api/hub/invites", { machineId, preventExisting: true }),
    renamePeer: (machineId: string, displayName: string, expectedName: string): Promise<{ machineId: string; displayName: string }> => put(`/api/hub/peers/${segment(machineId)}/name`, { displayName, expectedName }),
    revoke: (machineId: string): Promise<void> => post(`/api/hub/peers/${segment(machineId)}/revoke`),
  },
  sync: {
    overview: (): Promise<SyncOverview> => get("/api/sync/settings"),
    folder: (storePath?: string): Promise<SyncOverview> => post("/api/sync/settings", { action: "folder", ...(storePath ? { storePath } : {}) }),
    joinHub: (body: { hubUrl: string; inviteToken: string; machineId: string; label?: string; allowInsecureRemote?: boolean }): Promise<SyncOverview> => post("/api/sync/settings", { action: "joinHub", ...body }),
  },
  events(onEvent: (event: MessageEvent<string>) => void, onError?: (event: Event) => void): EventSource {
    const EventSourceConstructor = EventSource as unknown as new (url: string, options: { withCredentials: boolean }) => EventSource;
    const source = new EventSourceConstructor("/api/events", { withCredentials: true });
    source.addEventListener("message", onEvent as EventListener);
    source.addEventListener("error", event => onError?.(event));
    return source;
  },
  getAuthState,
};

export interface Diagnostic { severity: "error" | "warning" | "notice"; code?: string; message: string; path?: string; hint?: string }
export type McpDraft = McpConfig & { name: string };
export type { AdapterId, AuthMode, ScopeManifest };
