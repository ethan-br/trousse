import { randomBytes, webcrypto } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { Context, Effect, Layer, Schema } from "effect";
import { atomicWriteFile, VaultLockedError } from "@trousse/core";
import { withFileLock } from "./file-lock";

const strict = { onExcessProperty: "error" as const };
export const VaultEncryptedEnvelope = Schema.Struct({
  version: Schema.Literal(1), vaultId: Schema.String, revision: Schema.Number,
  updatedAt: Schema.String, alg: Schema.Literal("AES-256-GCM"), iv: Schema.String, ciphertext: Schema.String,
});
export type VaultEncryptedEnvelope = Schema.Schema.Type<typeof VaultEncryptedEnvelope>;
export const OAuthTokenRecord = Schema.Struct({
  accessToken: Schema.String, refreshToken: Schema.optional(Schema.String), tokenType: Schema.String,
  expiresAt: Schema.optional(Schema.String), scope: Schema.optional(Schema.String), clientId: Schema.optional(Schema.String),
  clientSecret: Schema.optional(Schema.String), tokenEndpoint: Schema.String, resource: Schema.optional(Schema.String),
  authorizationEndpoint: Schema.optional(Schema.String), registrationMode: Schema.Literal("dcr", "cimd", "manual"), updatedAt: Schema.String,
});
export type OAuthTokenRecord = Schema.Schema.Type<typeof OAuthTokenRecord>;
export const VaultPayload = Schema.Struct({
  secrets: Schema.Record({ key: Schema.String, value: Schema.String }),
  oauth: Schema.Record({ key: Schema.String, value: OAuthTokenRecord }),
});
export type VaultPayload = Schema.Schema.Type<typeof VaultPayload>;
export interface VaultMeta { readonly vaultId: string; readonly revision: number; readonly updatedAt?: string }
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const b64url = (v: Uint8Array) => Buffer.from(v).toString("base64url");
const decode64 = (v: string) => new Uint8Array(Buffer.from(v, "base64url"));
const ownMap = <T>(input: Readonly<Record<string, T>>): Record<string, T> => {
  const out = Object.create(null) as Record<string, T>;
  for (const key of Object.keys(input)) Object.defineProperty(out, key, { value: input[key], enumerable: true, configurable: true, writable: true });
  return out;
};
const safePayload = (p: VaultPayload): VaultPayload => ({ secrets: ownMap(p.secrets), oauth: ownMap(p.oauth) });
const decodePayload = (input: unknown): VaultPayload => {
  Schema.decodeUnknownSync(VaultPayload, strict)(input);
  const raw = input as { secrets: Record<string, string>; oauth: Record<string, OAuthTokenRecord> };
  return { secrets: ownMap(raw.secrets), oauth: ownMap(raw.oauth) };
};
const aadFor = (e: Pick<VaultEncryptedEnvelope, "version" | "vaultId" | "revision">) => encoder.encode(`trousse-vault:${e.version}:${e.vaultId}:${e.revision}`);

export const generateVaultKey = (): string => formatVaultKey(randomBytes(32));
export const formatVaultKey = (key: Uint8Array | string): string => {
  const bytes = typeof key === "string" ? decode64(key) : key;
  if (bytes.byteLength !== 32) throw new VaultLockedError({ message: "Invalid vault key" });
  return `trousse-key-v1-${b64url(bytes)}`;
};
export const parseVaultKey = (formatted: string): Uint8Array => {
  const match = /^trousse-key-v1-([A-Za-z0-9_-]{43})$/.exec(formatted);
  if (!match) throw new VaultLockedError({ message: "Invalid vault key" });
  const key = decode64(match[1]!);
  if (key.byteLength !== 32) throw new VaultLockedError({ message: "Invalid vault key" });
  return key;
};
const keyBytes = (key: Uint8Array | string) => typeof key === "string" ? (key.startsWith("trousse-key-v1-") ? parseVaultKey(key) : decode64(key)) : key;
const importAesKey = async (key: Uint8Array | string, usages: ("encrypt" | "decrypt")[]): Promise<CryptoKey> => {
  const input = keyBytes(key);
  if (input.byteLength !== 32) throw new VaultLockedError({ message: "Invalid vault key" });
  const copy = new Uint8Array(input.byteLength); copy.set(input);
  return webcrypto.subtle.importKey("raw", copy, "AES-GCM", false, usages);
};
export const encryptVaultPayload = async (key: Uint8Array | string, payload: VaultPayload, meta: VaultMeta): Promise<VaultEncryptedEnvelope> => {
  try {
    const iv = randomBytes(12);
    const base = { version: 1 as const, vaultId: meta.vaultId, revision: meta.revision, updatedAt: meta.updatedAt ?? new Date().toISOString(), alg: "AES-256-GCM" as const };
    const cryptoKey = await importAesKey(key, ["encrypt"]);
    const plaintext = encoder.encode(JSON.stringify(safePayload(decodePayload(payload))));
    const encrypted = await webcrypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aadFor(base), tagLength: 128 }, cryptoKey, plaintext);
    return { ...base, iv: b64url(iv), ciphertext: b64url(new Uint8Array(encrypted)) };
  } catch { throw new VaultLockedError({ message: "Unable to encrypt vault" }); }
};
export const decryptVaultPayload = async (key: Uint8Array | string, input: VaultEncryptedEnvelope | unknown): Promise<VaultPayload> => {
  try {
    const envelope = Schema.decodeUnknownSync(VaultEncryptedEnvelope, strict)(input);
    const cryptoKey = await importAesKey(key, ["decrypt"]);
    const plaintext = await webcrypto.subtle.decrypt({ name: "AES-GCM", iv: decode64(envelope.iv), additionalData: aadFor(envelope), tagLength: 128 }, cryptoKey, decode64(envelope.ciphertext));
    return safePayload(decodePayload(JSON.parse(decoder.decode(plaintext))));
  } catch { throw new VaultLockedError({ message: "Vault is locked or its contents are invalid" }); }
};
export interface LoadedVault { readonly payload: VaultPayload; readonly revision: number; readonly vaultId: string; readonly updatedAt: string }
const mutexes = new Map<string, Promise<void>>();
export const withVaultLock = async <T>(vaultPath: string, fn: () => Promise<T>): Promise<T> => {
  const absolute = path.resolve(vaultPath); const previous = mutexes.get(absolute) ?? Promise.resolve();
  let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; }); const queued = previous.then(() => gate);
  mutexes.set(absolute, queued); await previous;
  try {
    return await withFileLock(`${absolute}.lock`, fn, { maxAttempts: 200, retryDelayMs: 25 });
  } finally { release(); if (mutexes.get(absolute) === queued) mutexes.delete(absolute); }
};
const loadVaultUnlocked = async (vaultPath: string, key: Uint8Array | string): Promise<LoadedVault> => {
  let contents: string;
  try { contents = await fs.readFile(vaultPath, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") throw e; throw new VaultLockedError({ message: "Vault is unavailable or invalid" }); }
  let raw: unknown; try { raw = JSON.parse(contents); } catch { throw new VaultLockedError({ message: "Vault is unavailable or invalid" }); }
  try { const envelope = Schema.decodeUnknownSync(VaultEncryptedEnvelope, strict)(raw); const payload = await decryptVaultPayload(key, envelope); return { payload, revision: envelope.revision, vaultId: envelope.vaultId, updatedAt: envelope.updatedAt }; }
  catch { throw new VaultLockedError({ message: "Vault is locked or its contents are invalid" }); }
};
export const loadVault = (vaultPath: string, key: Uint8Array | string): Promise<LoadedVault> => withVaultLock(vaultPath, () => loadVaultUnlocked(vaultPath, key));
const saveVaultUnlocked = async (vaultPath: string, key: Uint8Array | string, payload: VaultPayload, options: { expectedRevision?: number; vaultId?: string } = {}): Promise<LoadedVault & { envelopeJson: string }> => {
  let revision = 0; let vaultId = options.vaultId ?? randomBytes(16).toString("hex");
  try { const prior = await loadVaultUnlocked(vaultPath, key); revision = prior.revision; vaultId = options.vaultId ?? prior.vaultId; }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  if (options.expectedRevision !== undefined && revision !== options.expectedRevision) throw new VaultLockedError({ message: "Vault revision conflict" });
  const envelope = await encryptVaultPayload(key, payload, { vaultId, revision: revision + 1 });
  const envelopeJson = `${JSON.stringify(envelope, null, 2)}\n`;
  await atomicWriteFile(path.resolve(vaultPath), envelopeJson, 0o600);
  return { payload: safePayload(payload), revision: envelope.revision, vaultId, updatedAt: envelope.updatedAt, envelopeJson };
};
export const saveVault = (vaultPath: string, key: Uint8Array | string, payload: VaultPayload, options: { expectedRevision?: number; vaultId?: string } = {}): Promise<LoadedVault> => withVaultLock(vaultPath, () => saveVaultUnlocked(vaultPath, key, payload, options));
export interface VaultApi {
  readonly getSecret: (name: string) => Effect.Effect<string | undefined, VaultLockedError>;
  readonly setSecret: (name: string, value: string) => Effect.Effect<void, VaultLockedError>;
  readonly deleteSecret: (name: string) => Effect.Effect<void, VaultLockedError>;
  readonly listSecretNames: () => Effect.Effect<readonly string[], VaultLockedError>;
  readonly getOAuthToken: (id: string) => Effect.Effect<OAuthTokenRecord | undefined, VaultLockedError>;
  readonly setOAuthToken: (id: string, token: OAuthTokenRecord) => Effect.Effect<void, VaultLockedError>;
  readonly updateOAuthTokenIf: (id: string, expected: OAuthTokenRecord, token: OAuthTokenRecord) => Effect.Effect<OAuthTokenRecord | undefined, VaultLockedError>;
  readonly updateOAuthTokenIfWithEnvelope?: (id: string, expected: OAuthTokenRecord, token: OAuthTokenRecord) => Effect.Effect<{ token: OAuthTokenRecord; envelopeJson?: string } | undefined, VaultLockedError>;
  readonly commitOAuthTokenFromEnvelope?: (id: string, expected: OAuthTokenRecord, token: OAuthTokenRecord, authoritativeEnvelope: string | null, commit: (envelopeJson: string) => Promise<void>) => Promise<{ token: OAuthTokenRecord; replaced: boolean }>;
  readonly deleteOAuthToken: (id: string) => Effect.Effect<void, VaultLockedError>;
  readonly listOAuthMcps: () => Effect.Effect<readonly string[], VaultLockedError>;
}
export class VaultService extends Context.Tag("@trousse/proxy/VaultService")<VaultService, VaultApi>() {}
export const makeVaultService = (vaultPath: string, key: Uint8Array | string): VaultApi => {
  const sameOAuthToken = (current: OAuthTokenRecord, expected: OAuthTokenRecord): boolean => current.accessToken === expected.accessToken
    && current.refreshToken === expected.refreshToken && current.tokenType === expected.tokenType && current.expiresAt === expected.expiresAt
    && current.scope === expected.scope && current.clientId === expected.clientId && current.clientSecret === expected.clientSecret
    && current.tokenEndpoint === expected.tokenEndpoint && current.resource === expected.resource
    && current.authorizationEndpoint === expected.authorizationEndpoint && current.registrationMode === expected.registrationMode
    && current.updatedAt === expected.updatedAt;
  let api!: VaultApi;
  const mutate = (fn: (p: { secrets: Record<string, string>; oauth: Record<string, OAuthTokenRecord> }) => void) => Effect.tryPromise({ try: async () => {
    await withVaultLock(vaultPath, async () => {
      let existing: LoadedVault;
      try { existing = await loadVaultUnlocked(vaultPath, key); }
      catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") existing = { payload: { secrets: Object.create(null), oauth: Object.create(null) }, revision: 0, vaultId: randomBytes(16).toString("hex"), updatedAt: new Date().toISOString() }; else throw e; }
      const payload = safePayload(existing.payload) as { secrets: Record<string, string>; oauth: Record<string, OAuthTokenRecord> }; fn(payload); await saveVaultUnlocked(vaultPath, key, payload, { expectedRevision: existing.revision, vaultId: existing.vaultId });
    });
  }, catch: () => new VaultLockedError({ message: "Vault operation failed" }) });
  const read = Effect.tryPromise({ try: () => loadVault(vaultPath, key), catch: () => new VaultLockedError({ message: "Vault operation failed" }) });
  api = {
    getSecret: (n) => read.pipe(Effect.map((v) => v.payload.secrets[n])),
    setSecret: (n, v) => mutate((p) => { p.secrets[n] = v; }),
    deleteSecret: (n) => mutate((p) => { delete p.secrets[n]; }),
    listSecretNames: () => read.pipe(Effect.map((v) => Object.keys(v.payload.secrets))),
    getOAuthToken: (n) => read.pipe(Effect.map((v) => v.payload.oauth[n])),
    setOAuthToken: (n, v) => mutate((p) => { p.oauth[n] = v; }),
    updateOAuthTokenIf: (n, expected, next) => Effect.tryPromise({ try: async () => withVaultLock(vaultPath, async () => {
      let existing: LoadedVault;
      try { existing = await loadVaultUnlocked(vaultPath, key); }
      catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; }
      const current = existing.payload.oauth[n];
      if (!current) return undefined;
      if (
        current.accessToken !== expected.accessToken
        || current.refreshToken !== expected.refreshToken
        || current.tokenType !== expected.tokenType
        || current.expiresAt !== expected.expiresAt
        || current.scope !== expected.scope
        || current.clientId !== expected.clientId
        || current.clientSecret !== expected.clientSecret
        || current.tokenEndpoint !== expected.tokenEndpoint
        || current.resource !== expected.resource
        || current.authorizationEndpoint !== expected.authorizationEndpoint
        || current.registrationMode !== expected.registrationMode
        || current.updatedAt !== expected.updatedAt
      ) return current;
      const payload = safePayload(existing.payload) as { secrets: Record<string, string>; oauth: Record<string, OAuthTokenRecord> };
      payload.oauth[n] = next;
      await saveVaultUnlocked(vaultPath, key, payload, { expectedRevision: existing.revision, vaultId: existing.vaultId });
      return next;
    }), catch: () => new VaultLockedError({ message: "Vault operation failed" }) }),
    updateOAuthTokenIfWithEnvelope: (n, expected, next) => Effect.tryPromise({ try: async () => withVaultLock(vaultPath, async () => {
      let existing: LoadedVault;
      try { existing = await loadVaultUnlocked(vaultPath, key); }
      catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; }
      const current = existing.payload.oauth[n];
      if (!current) return undefined;
      if (!sameOAuthToken(current, expected)) return { token: current };
      const payload = safePayload(existing.payload) as { secrets: Record<string, string>; oauth: Record<string, OAuthTokenRecord> };
      payload.oauth[n] = next;
      const saved = await saveVaultUnlocked(vaultPath, key, payload, { expectedRevision: existing.revision, vaultId: existing.vaultId });
      return { token: next, envelopeJson: saved.envelopeJson };
    }), catch: () => new VaultLockedError({ message: "Vault operation failed" }) }),
    commitOAuthTokenFromEnvelope: async (n, expected, token, authoritativeEnvelope, commit) => withVaultLock(vaultPath, async () => {
      let payload: VaultPayload = { secrets: Object.create(null), oauth: Object.create(null) };
      let revision = 0; let vaultId = randomBytes(16).toString("hex");
      if (authoritativeEnvelope !== null) {
        const envelope = Schema.decodeUnknownSync(VaultEncryptedEnvelope, strict)(JSON.parse(authoritativeEnvelope));
        payload = await decryptVaultPayload(key, envelope); revision = envelope.revision; vaultId = envelope.vaultId;
      }
      const current = payload.oauth[n];
      if (!current) {
        if (authoritativeEnvelope === null) await fs.rm(path.resolve(vaultPath), { force: true });
        else await atomicWriteFile(path.resolve(vaultPath), authoritativeEnvelope, 0o600);
        throw new VaultLockedError({ message: "OAuth token was removed on Hub during refresh" });
      }
      if (!sameOAuthToken(current, expected)) {
        if (authoritativeEnvelope === null) throw new VaultLockedError({ message: "OAuth token was removed on Hub during refresh" });
        await atomicWriteFile(path.resolve(vaultPath), authoritativeEnvelope, 0o600);
        return { token: current, replaced: true };
      }
      const nextPayload = safePayload(payload) as { secrets: Record<string, string>; oauth: Record<string, OAuthTokenRecord> };
      nextPayload.oauth[n] = token;
      const encrypted = await encryptVaultPayload(key, nextPayload, { vaultId, revision: revision + 1 });
      const envelopeJson = `${JSON.stringify(encrypted, null, 2)}\n`;
      await atomicWriteFile(path.resolve(vaultPath), envelopeJson, 0o600);
      await commit(envelopeJson);
      return { token, replaced: false };
    }),
    deleteOAuthToken: (n) => mutate((p) => { delete p.oauth[n]; }),
    listOAuthMcps: () => read.pipe(Effect.map((v) => Object.keys(v.payload.oauth))),
  };
  return api;
};
export const VaultLive = (vaultPath: string, key: Uint8Array | string) => Layer.succeed(VaultService, makeVaultService(vaultPath, key));
