import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StorageError } from "@trousse/core";
import { generateVaultKey, parseVaultKey, encryptVaultPayload, decryptVaultPayload, saveVault, loadVault, makeVaultService, type VaultPayload } from "../src/vault";
import { makeLiveKeychain, ensureVaultKey } from "../src/keychain";
import { resolveStdioEnv } from "../src/exec";
import { startHttpProxy } from "../src/http-proxy";
import { authorizeOAuth, discoverOAuth, ensureFreshToken, registerOAuthClient, type RefreshLease } from "../src/oauth";
import { Effect } from "effect";

describe("encrypted vault", () => {
  test("round-trips secrets including __proto__, rejects wrong key and tampering", async () => {
    const key = generateVaultKey(); expect(parseVaultKey(key)).toHaveLength(32);
    const secrets = Object.create(null) as Record<string, string>; secrets.__proto__ = "safe";
    const payload: VaultPayload = { secrets, oauth: Object.create(null) as VaultPayload["oauth"] };
    const env = await encryptVaultPayload(key, payload, { vaultId: "vault-a", revision: 4 });
    expect((await decryptVaultPayload(key, env)).secrets["__proto__"]).toBe("safe");
    await expect(decryptVaultPayload(generateVaultKey(), env)).rejects.toThrow();
    await expect(decryptVaultPayload(key, { ...env, revision: 5 })).rejects.toThrow();
    await expect(decryptVaultPayload(key, { ...env, ciphertext: `${env.ciphertext[0] === "A" ? "B" : "A"}${env.ciphertext.slice(1)}` })).rejects.toThrow();
  });
  test("writes with 0600 and enforces optimistic revisions", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-vault-")); const file = path.join(dir, "vault.enc.json"); const key = generateVaultKey();
    try {
      const first = await saveVault(file, key, { secrets: { token: "value" }, oauth: {} });
      if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600); expect((await loadVault(file, key)).payload.secrets.token).toBe("value");
      await expect(saveVault(file, key, first.payload, { expectedRevision: 0 })).rejects.toThrow("revision conflict");
      const contenders = await Promise.allSettled([saveVault(file, key, { secrets: { a: "1" }, oauth: {} }, { expectedRevision: 1 }), saveVault(file, key, { secrets: { b: "2" }, oauth: {} }, { expectedRevision: 1 })]);
      expect(contenders.filter((v) => v.status === "fulfilled")).toHaveLength(1); expect(contenders.filter((v) => v.status === "rejected")).toHaveLength(1); expect((await loadVault(file, key)).revision).toBe(2);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  test("requires exactly 32 byte AES keys and preserves concurrent mutations", async () => {
    await expect(encryptVaultPayload(new Uint8Array(16), { secrets: {}, oauth: {} }, { vaultId: "v", revision: 1 })).rejects.toThrow();
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-vault-race-")); const file = path.join(dir, "vault"); const svc = makeVaultService(file, generateVaultKey());
    try { await Promise.all(Array.from({ length: 8 }, (_, i) => Effect.runPromise(svc.setSecret(`key${i}`, `${i}`)))); expect(await Effect.runPromise(svc.listSecretNames())).toHaveLength(8); } finally { await rm(dir, { recursive: true, force: true }); }
  });
  test("recovers an interrupted write lock whose pid is no longer alive",async()=>{const dir=await mkdtemp(path.join(os.tmpdir(),"trousse-stale-lock-"));const file=path.join(dir,"vault");const key=generateVaultKey();try{await Bun.write(`${file}.lock`,JSON.stringify({pid:2147483647,createdAt:Date.now()}));await saveVault(file,key,{secrets:{ok:"yes"},oauth:{}});expect((await loadVault(file,key)).payload.secrets.ok).toBe("yes");}finally{await rm(dir,{recursive:true,force:true});}});
  test("serializes concurrent stale-lock reclaimers including abandoned guards and path aliases without stealing a live lock", async () => {
    const { createHash } = await import("node:crypto");
    const { symlink } = await import("node:fs/promises");
    const { acquireFileLock } = await import("../src/file-lock");
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-lock-race-"));
    const lockDir = path.join(dir, "locks");
    const aliasDir = path.join(dir, "alias-locks");
    const lockPath = path.resolve(path.join(lockDir, "shared.lock"));
    let aliasLockPath = lockPath;
    try {
      await (await import("node:fs/promises")).mkdir(lockDir, { recursive: true });
      if (process.platform === "win32") {
        aliasLockPath = path.join(lockDir, "SHARED.LOCK");
      } else {
        await symlink(lockDir, aliasDir);
        aliasLockPath = path.join(aliasDir, "shared.lock");
      }
      const deadMain = JSON.stringify({ pid: 2147483647, token: "dead-owner", createdAt: Date.now() });
      await Bun.write(lockPath, deadMain);
      const digest = createHash("sha256").update(deadMain).digest("hex").slice(0, 16);
      const seededGuard = `${lockPath}.r0-${digest}`;
      await Bun.write(seededGuard, JSON.stringify({ pid: 2147483646, token: "abandoned-guard", createdAt: Date.now() }));
      let activeHolders = 0;
      let maxConcurrent = 0;
      const runContender = async (candidatePath: string) => {
        const handle = await acquireFileLock(candidatePath, { maxAttempts: 200, retryDelayMs: 5 });
        activeHolders += 1;
        maxConcurrent = Math.max(maxConcurrent, activeHolders);
        await new Promise((resolve) => setTimeout(resolve, 25));
        const onDisk = JSON.parse(await Bun.file(lockPath).text()) as { token: string };
        expect(onDisk.token).toBe(handle.token);
        activeHolders -= 1;
        await handle.release();
      };
      await Promise.all(Array.from({ length: 6 }, () => runContender(aliasLockPath)));
      expect(maxConcurrent).toBe(1);
      expect(await Bun.file(seededGuard).exists()).toBe(false);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  test("service names never expose secret values", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-service-")); const key = generateVaultKey(); const svc = makeVaultService(path.join(dir, "vault"), key);
    try { await Effect.runPromise(svc.setSecret("token", "super-secret")); expect(await Effect.runPromise(svc.listSecretNames())).toEqual(["token"]); } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe("keychain and stdio", () => {
  test.skipIf(process.platform === "win32")("uses env key and rejects permissive Linux keyfiles", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-keychain-")); const key = generateVaultKey();
    try {
      const env = makeLiveKeychain({ configDir: dir, platform: "linux", env: { TROUSSE_VAULT_KEY: key } }); expect(await env.getVaultKey()).toBe(key);
      const fallback = makeLiveKeychain({ configDir: dir, platform: "linux", env: {}, commandRunner: async () => { const error=Object.assign(new Error("not installed"),{code:"ENOENT"}); throw error; } });
      await fallback.setVaultKey(key); expect(await fallback.getVaultKey()).toBe(key);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  test.skipIf(process.platform === "win32")("rejects permissive POSIX vault key modes", async()=>{const dir=await mkdtemp(path.join(os.tmpdir(),"trousse-posix-key-"));const key=generateVaultKey();const fs=await import("node:fs/promises");const fallback=makeLiveKeychain({configDir:dir,platform:"linux",env:{},commandRunner:async()=>{const e=Object.assign(new Error("missing"),{code:"ENOENT"});throw e;}});try{await fallback.setVaultKey(key);await fs.chmod(path.join(dir,"vault.key"),0o644);await expect(fallback.getVaultKey()).rejects.toThrow("permissions");}finally{await rm(dir,{recursive:true,force:true});}});
  test.skipIf(process.platform !== "win32")("uses real DPAPI key storage and strips explicit directory grants before writing daemon state", async () => {
    const { mkdir } = await import("node:fs/promises");
    const { TrousseDaemon } = await import("../../daemon/src/daemon");
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-windows-secure-"));
    const vaultDir = path.join(dir, "config");
    const stateDir = path.join(dir, "state");
    const keychain = makeLiveKeychain({ configDir: vaultDir, platform: "win32", env: {} });
    const readAclSids = async (targetPath: string): Promise<string[]> => {
      const script = [
        "$ErrorActionPreference='Stop'",
        "$p=[Console]::In.ReadLine()",
        "$sec=[Security.AccessControl.AccessControlSections]::Access",
        "$acl=if([IO.Directory]::Exists($p)){[IO.Directory]::GetAccessControl($p,$sec)}else{[IO.File]::GetAccessControl($p,$sec)}",
        "foreach($r in @($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))){[Console]::Out.WriteLine($r.IdentityReference.Value)}",
      ].join("; ");
      const proc = Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], { stdin: Buffer.from(`${targetPath}\n`), stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, code] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
      expect(code, stderr).toBe(0);
      return [...new Set(stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))];
    };
    try {
      const key = generateVaultKey();
      await keychain.setVaultKey(key);
      expect(await keychain.getVaultKey()).toBe(key);
      await mkdir(stateDir, { recursive: true });
      const grant = Bun.spawn(["icacls.exe", stateDir, "/grant", "*S-1-5-32-545:(OI)(CI)(RX)"], { stdout: "ignore", stderr: "pipe" });
      expect(await grant.exited, await grant.stderr.text()).toBe(0);
      const daemon = new TrousseDaemon({ stateDir, mcps: {}, vault: makeVaultService(path.join(dir, "vault"), key) });
      const handle = await daemon.start();
      try {
        const who = Bun.spawn(["whoami.exe", "/user", "/fo", "csv", "/nh"], { stdout: "pipe" });
        const sid = (await who.stdout.text()).match(/S-1-\d+(?:-\d+)+/)?.[0];
        expect(await who.exited).toBe(0);
        expect(sid).toBeDefined();
        expect(await readAclSids(stateDir)).toEqual([sid!]);
        expect(await readAclSids(handle.statePath)).toEqual([sid!]);
      } finally { await daemon.stop(); }
    } finally { await rm(dir, { recursive: true, force: true }); }
  }, 15_000);
  test("routes platform operations through the injectable runner", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-os-keychain-")); const key = generateVaultKey(); const seen: string[] = [];
    try {
      const mac = makeLiveKeychain({ configDir: dir, platform: "darwin", env: {}, commandRunner: async (cmd, args) => { seen.push(`${cmd} ${args[0]}`); return { code: 0, stdout: cmd === "security" || cmd === "powershell" ? `${key}\n` : `${key}\n`, stderr: "" }; } });
      expect(await mac.getVaultKey()).toBe(key); await mac.setVaultKey(key); expect(seen).toEqual(["security -i", "security -i"]);
      const linux = makeLiveKeychain({ configDir: dir, platform: "linux", env: {}, commandRunner: async (cmd, args) => { seen.push(`${cmd} ${args[0]}`); return { code: 0, stdout: `${key}\n`, stderr: "" }; } });
      expect(await linux.getVaultKey()).toBe(key); expect(seen.at(-1)).toBe("secret-tool lookup");
      await Bun.write(path.join(dir, "vault.dpapi"), "protected");
      const windows = makeLiveKeychain({ configDir: dir, platform: "win32", env: {}, commandRunner: async (cmd) => { seen.push(cmd); return { code: 0, stdout: `${key}\n`, stderr: "" }; } });
      expect(await windows.getVaultKey()).toBe(key); expect(seen.at(-1)).toBe("powershell.exe");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  test("provisions one key across client instances and never changes a native backend on outage",async()=>{const dir=await mkdtemp(path.join(os.tmpdir(),"trousse-key-race-"));let stored:string|undefined;let down=false;const runner=async(_cmd:string,args:readonly string[],input?:string)=>{if(down)throw new Error("temporary keyring outage");if(args[0]==="lookup")return {code:stored?0:1,stdout:stored??"",stderr:stored?"":"not found"};stored=input;return {code:0,stdout:"",stderr:""};};const a=makeLiveKeychain({configDir:dir,platform:"linux",env:{},commandRunner:runner}),b=makeLiveKeychain({configDir:dir,platform:"linux",env:{},commandRunner:runner});try{const [one,two]=await Promise.all([ensureVaultKey(a),ensureVaultKey(b)]);expect(one).toBe(two);expect(stored).toBe(one);down=true;await expect(ensureVaultKey(makeLiveKeychain({configDir:dir,platform:"linux",env:{},commandRunner:runner}))).rejects.toThrow();}finally{await rm(dir,{recursive:true,force:true});}});
  test("treats empty-output Secret Service exit 1 as missing and scopes account attributes by config dir",async()=>{const first=await mkdtemp(path.join(os.tmpdir(),"trousse-key-scope-a-")),second=await mkdtemp(path.join(os.tmpdir(),"trousse-key-scope-b-"));const accounts:string[]=[];const runner=async(_command:string,args:readonly string[])=>{accounts.push(args.at(-1)!);return {code:1,stdout:"",stderr:""};};try{expect(await makeLiveKeychain({configDir:first,platform:"linux",env:{},commandRunner:runner}).getVaultKey()).toBeUndefined();expect(await makeLiveKeychain({configDir:second,platform:"linux",env:{},commandRunner:runner}).getVaultKey()).toBeUndefined();expect(accounts[0]).not.toBe(accounts[1]);expect(accounts[0]).toMatch(/^trousse-vault-[a-f0-9]{16}$/);}finally{await rm(first,{recursive:true,force:true});await rm(second,{recursive:true,force:true});}});
  test("falls back to a 0600 keyfile when secret-tool cannot reach Secret Service before a native backend is chosen", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-headless-key-"));
    const deniedDir = await mkdtemp(path.join(os.tmpdir(), "trousse-key-denied-"));
    const key = generateVaultKey();
    const fs = await import("node:fs/promises");
    const down = async () => ({ code: 1, stdout: "", stderr: "Could not connect: No such file or directory" });
    const deniedText = "org.freedesktop.DBus.Error.AccessDenied: An AppArmor policy prevents this sender from sending this message";
    try {
      const keychain = makeLiveKeychain({ configDir: dir, platform: "linux", env: {}, commandRunner: down });
      expect(await keychain.getVaultKey()).toBeUndefined();
      await expect(fs.access(path.join(dir, "vault.key.backend"))).rejects.toThrow();
      await keychain.setVaultKey(key);
      expect(await keychain.getVaultKey()).toBe(key);
      expect((await fs.readFile(path.join(dir, "vault.key.backend"), "utf8")).trim()).toBe("file");
      if (process.platform !== "win32") expect((await fs.stat(path.join(dir, "vault.key"))).mode & 0o777).toBe(0o600);
      const denied = makeLiveKeychain({ configDir: deniedDir, platform: "linux", env: {}, commandRunner: async () => ({ code: 1, stdout: "", stderr: deniedText }) });
      await expect(denied.getVaultKey()).rejects.toBeInstanceOf(StorageError);
      await expect(denied.setVaultKey(key)).rejects.toBeInstanceOf(StorageError);
      await expect(fs.access(path.join(deniedDir, "vault.key"))).rejects.toThrow();
      await expect(fs.access(path.join(deniedDir, "vault.key.backend"))).rejects.toThrow();
      for (const sample of [
        { stderr: "org.freedesktop.DBus.Error.InvalidArgs: Object not found", fallback: false },
        { stderr: "GDBus.Error:org.freedesktop.DBus.Error.Spawn.ChildExited: Process org.freedesktop.secrets exited with status 1", fallback: true },
        { stderr: "The session does not exist", fallback: true },
      ]) {
        const sampleDir = await mkdtemp(path.join(os.tmpdir(), "trousse-secret-class-"));
        const sampleKeychain = makeLiveKeychain({ configDir: sampleDir, platform: "linux", env: {}, commandRunner: async () => ({ code: 1, stdout: "", stderr: sample.stderr }) });
        try {
          if (sample.fallback) {
            expect(await sampleKeychain.getVaultKey()).toBeUndefined();
            await expect(fs.access(path.join(sampleDir, "vault.key.backend"))).rejects.toThrow();
            await sampleKeychain.setVaultKey(key);
            expect((await fs.readFile(path.join(sampleDir, "vault.key.backend"), "utf8")).trim()).toBe("file");
            expect(await sampleKeychain.getVaultKey()).toBe(key);
          } else {
            await expect(sampleKeychain.getVaultKey()).rejects.toBeInstanceOf(StorageError);
            await expect(sampleKeychain.setVaultKey(key)).rejects.toBeInstanceOf(StorageError);
            await expect(fs.access(path.join(sampleDir, "vault.key"))).rejects.toThrow();
            await expect(fs.access(path.join(sampleDir, "vault.key.backend"))).rejects.toThrow();
          }
        } finally { await rm(sampleDir, { recursive: true, force: true }); }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(deniedDir, { recursive: true, force: true });
    }
  });
  test("wraps a native secret-tool ENOENT as StorageError and does not let a lookup claim the file backend", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-native-enoent-"));
    const key = generateVaultKey();
    const fs = await import("node:fs/promises");
    let stored: string | undefined;
    let failStore = false;
    const runner = async (_command: string, args: readonly string[], input?: string) => {
      if (failStore && args[0] === "store") { const error = Object.assign(new Error("spawn secret-tool ENOENT"), { code: "ENOENT" }); throw error; }
      if (args[0] === "lookup") return { code: stored ? 0 : 1, stdout: stored ?? "", stderr: stored ? "" : "not found" };
      stored = input;
      return { code: 0, stdout: "", stderr: "" };
    };
    let releaseLookup!: () => void;
    const lookupHold = new Promise<void>((resolve) => { releaseLookup = resolve; });
    let lookupSeen!: () => void;
    const lookupSeenPromise = new Promise<void>((resolve) => { lookupSeen = resolve; });
    let releaseStore!: () => void;
    const storeHold = new Promise<void>((resolve) => { releaseStore = resolve; });
    let storeSeen!: () => void;
    const storeSeenPromise = new Promise<void>((resolve) => { storeSeen = resolve; });
    let raceStored: string | undefined;
    let holdLookup = true;
    const raceRunner = async (_command: string, args: readonly string[], input?: string) => {
      if (args[0] === "lookup") {
        if (holdLookup) { lookupSeen(); await lookupHold; return { code: 1, stdout: "", stderr: "Could not connect: No such file or directory" }; }
        return { code: raceStored ? 0 : 1, stdout: raceStored ?? "", stderr: raceStored ? "" : "not found" };
      }
      if (args[0] === "store") { storeSeen(); await storeHold; raceStored = input; return { code: 0, stdout: "", stderr: "" }; }
      return { code: 1, stdout: "", stderr: "not found" };
    };
    const raceDir = await mkdtemp(path.join(os.tmpdir(), "trousse-key-race-lookup-"));
    try {
      const native = makeLiveKeychain({ configDir: dir, platform: "linux", env: {}, commandRunner: runner });
      await native.setVaultKey(key);
      failStore = true;
      await expect(native.setVaultKey(key)).rejects.toBeInstanceOf(StorageError);
      expect((await fs.readFile(path.join(dir, "vault.key.backend"), "utf8")).trim()).toBe("native");
      await expect(fs.access(path.join(dir, "vault.key"))).rejects.toThrow();
      const reader = makeLiveKeychain({ configDir: raceDir, platform: "linux", env: {}, commandRunner: raceRunner });
      const writer = makeLiveKeychain({ configDir: raceDir, platform: "linux", env: {}, commandRunner: raceRunner });
      const lookup = reader.getVaultKey();
      await lookupSeenPromise;
      const store = writer.setVaultKey(key);
      await storeSeenPromise;
      releaseLookup();
      expect(await lookup).toBeUndefined();
      await expect(fs.access(path.join(raceDir, "vault.key.backend"))).rejects.toThrow();
      releaseStore();
      await store;
      holdLookup = false;
      expect((await fs.readFile(path.join(raceDir, "vault.key.backend"), "utf8")).trim()).toBe("native");
      expect(await writer.getVaultKey()).toBe(key);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(raceDir, { recursive: true, force: true });
    }
  });
  test("keeps a committed native backend when secret-tool later exits because Secret Service is down", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-native-down-"));
    const key = generateVaultKey();
    const fs = await import("node:fs/promises");
    let stored: string | undefined;
    let down = false;
    const runner = async (_command: string, args: readonly string[], input?: string) => {
      if (down) return { code: 1, stdout: "", stderr: "GDBus.Error: org.freedesktop.DBus.Error.ServiceUnknown: org.freedesktop.secrets was not provided" };
      if (args[0] === "lookup") return { code: stored ? 0 : 1, stdout: stored ?? "", stderr: stored ? "" : "not found" };
      stored = input;
      return { code: 0, stdout: "", stderr: "" };
    };
    try {
      const keychain = makeLiveKeychain({ configDir: dir, platform: "linux", env: {}, commandRunner: runner });
      await keychain.setVaultKey(key);
      expect(await keychain.getVaultKey()).toBe(key);
      expect((await fs.readFile(path.join(dir, "vault.key.backend"), "utf8")).trim()).toBe("native");
      down = true;
      await expect(keychain.getVaultKey()).rejects.toBeInstanceOf(StorageError);
      await expect(keychain.setVaultKey(key)).rejects.toBeInstanceOf(StorageError);
      await expect(fs.access(path.join(dir, "vault.key"))).rejects.toThrow();
      expect((await fs.readFile(path.join(dir, "vault.key.backend"), "utf8")).trim()).toBe("native");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  test("resolves required MCP refs and fails closed when missing", () => {
    expect(resolveStdioEnv({ command: "x", env_refs: ["TOKEN"] }, { secrets: {} }, { TOKEN: "base" }).TOKEN).toBe("base");
    expect(() => resolveStdioEnv({ command: "x", env_refs: ["TOKEN"] }, { secrets: {} }, {})).toThrow();
  });
  test("strips every case-insensitive vault key alias after env merging",()=>{const result=resolveStdioEnv({command:"x",env:{trousse_vault_key:"static",Trousse_Vault_Key:"other",OK:"yes"}},{secrets:{}},{TROUSSE_VAULT_KEY:"base"});expect(Object.keys(result).map(k=>k.toUpperCase()).filter(k=>k==="TROUSSE_VAULT_KEY")).toEqual([]);expect(result.OK).toBe("yes");});
  test("executes a real Bun stdio command with vault-injected environment", async () => {
    const result = await (await import("../src/exec")).execStdioMcp({ command: process.execPath, args: ["-e", "process.stdout.write(process.env.TROUSSE_VAULT_KEY ? 'leaked' : 'safe'); process.exit(process.env.MCP_SECRET === 'resolved' ? 0 : 9)"], env_refs: ["MCP_SECRET"] }, { secrets: { MCP_SECRET: "resolved" } }, { stdio: "pipe", baseEnv: { TROUSSE_VAULT_KEY: "master" } });
    expect(typeof result === "number" ? result : result.exitCode).toBe(0); if (typeof result !== "number") expect(result.stdout).toBe("safe");
  });
});

describe("local HTTP proxy", () => {
  test("enforces loopback bearer and forwards MCP calls", async () => {
    const svc = makeVaultService(path.join(os.tmpdir(), `proxy-${crypto.randomUUID()}`), generateVaultKey());
    const server = startHttpProxy({ mcps: { demo: { url: "https://mcp.example/mcp" } }, vault: svc, loopbackToken: "test-token", fetcher: async (_input, init) => new Response(JSON.stringify({ auth: new Headers(init?.headers).get("authorization") }), { headers: { "content-type": "application/json" } }) });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      expect((await fetch(`${base}/mcp/demo`)).status).toBe(401);
      expect((await fetch(`${base}/mcp/demo`, { headers: { authorization: "Bearer test-token", origin: "https://example.com" } })).status).toBe(403);
      const response = await fetch(`${base}/mcp/demo`, { headers: { authorization: "Bearer test-token" } }); expect(response.status).toBe(200);
      const overridden = startHttpProxy({ mcps: { demo: { url: "https://base.example/mcp" } }, resolveMcp: (id, adapterId) => adapterId === "codex" && id === "demo" ? { url: "https://codex.example/mcp" } : undefined, vault: svc, loopbackToken: "test-token", fetcher: async (input) => new Response(String(input)) });
      try {
        const baseRoute = await fetch(`http://127.0.0.1:${overridden.port}/mcp/demo`, { headers: { authorization: "Bearer test-token" } });
        const adapterRoute = await fetch(`http://127.0.0.1:${overridden.port}/mcp/codex/demo`, { headers: { authorization: "Bearer test-token" } });
        expect(await baseRoute.text()).toBe("https://base.example/mcp");
        expect(await adapterRoute.text()).toBe("https://codex.example/mcp");
      } finally { overridden.stop(true); }
    } finally { server.stop(true); }
  });
  test("forwards the adapter OAuth token when its resource differs from the base MCP", async () => {
    const file = path.join(os.tmpdir(), `proxy-adapter-oauth-${crypto.randomUUID()}`);
    const vault = makeVaultService(file, generateVaultKey());
    const base = "https://base.example/mcp";
    const baseResource = "https://base.example/resource";
    const codex = "https://codex.example/mcp";
    const codexResource = "https://codex.example/resource";
    const record = (resource: string, accessToken: string) => ({ accessToken, tokenType: "Bearer", resource, tokenEndpoint: "https://auth.example/token", registrationMode: "manual" as const, updatedAt: new Date().toISOString() });
    await Effect.runPromise(vault.setOAuthToken("demo", record(baseResource, "base-token")));
    await Effect.runPromise(vault.setOAuthToken("demo:codex", record(codexResource, "codex-token")));
    const server = startHttpProxy({
      mcps: { demo: { url: base, oauth: { mode: "proxy", resource: baseResource } } },
      resolveMcp: (id, adapterId) => adapterId === "codex" && id === "demo" ? { url: codex, oauth: { mode: "proxy", resource: codexResource } } : undefined,
      vault, loopbackToken: "local",
      fetcher: async (_input, init) => new Response(new Headers(init?.headers).get("authorization") ?? "none"),
    });
    try {
      expect(await (await fetch(`http://127.0.0.1:${server.port}/mcp/demo`, { headers: { authorization: "Bearer local" } })).text()).toBe("Bearer base-token");
      expect(await (await fetch(`http://127.0.0.1:${server.port}/mcp/codex/demo`, { headers: { authorization: "Bearer local" } })).text()).toBe("Bearer codex-token");
    } finally { server.stop(true); await rm(file, { force: true }); }
  });
  test("injects vault header references and preserves event-stream responses", async () => {
    const file = path.join(os.tmpdir(), `proxy-${crypto.randomUUID()}`); const vault = makeVaultService(file, generateVaultKey()); await Effect.runPromise(vault.setSecret("API_TOKEN", "secret-value"));
    const server = startHttpProxy({ mcps: { demo: { url: "https://mcp.example/mcp", header_refs: { "x-api-key": "API_TOKEN" } } }, vault, loopbackToken: "auth", fetcher: async (_input, init) => {
      expect(new Headers(init?.headers).get("x-api-key")).toBe("secret-value"); return new Response("data: hello\n\n", { headers: { "content-type": "text/event-stream" } });
    } });
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/mcp/demo`, { headers: { authorization: "Bearer auth" } }); expect(response.headers.get("content-type")).toBe("text/event-stream"); expect(await response.text()).toContain("data: hello");
    } finally { server.stop(true); await rm(file, { force: true }); }
  });
  test("replays authenticated POST bodies after OAuth refresh", async () => {
    const file=path.join(os.tmpdir(),`proxy-post-${crypto.randomUUID()}`), vault=makeVaultService(file,generateVaultKey()); const url="https://mcp.example/mcp"; let upstreamCalls=0;
    await Effect.runPromise(vault.setOAuthToken("demo",{accessToken:"old",refreshToken:"r",tokenType:"Bearer",expiresAt:new Date(Date.now()+60000).toISOString(),tokenEndpoint:"https://auth.example/token",resource:url,registrationMode:"dcr",updatedAt:new Date().toISOString()}));
    const server=startHttpProxy({mcps:{demo:{url,oauth:{mode:"proxy"}}},vault,loopbackToken:"local",fetcher:async (_u,init)=>{if(new URL(String(_u)).pathname==="/token")return Response.json({access_token:"new",token_type:"Bearer",expires_in:3600});upstreamCalls++;expect(await new Response(init?.body).text()).toBe('{"hello":"world"}');return upstreamCalls===1?new Response("expired",{status:401}):new Response("ok");}});
    try { const r=await fetch(`http://127.0.0.1:${server.port}/mcp/demo`,{method:"POST",headers:{authorization:"Bearer local","content-type":"application/json"},body:'{"hello":"world"}'});expect(r.status).toBe(200);expect(upstreamCalls).toBe(2); } finally {server.stop(true);await rm(file,{force:true});}
  });
  test("blocks OAuth credentials when MCP resource changes", async()=>{const file=path.join(os.tmpdir(),`proxy-resource-${crypto.randomUUID()}`),vault=makeVaultService(file,generateVaultKey());await Effect.runPromise(vault.setOAuthToken("demo",{accessToken:"secret",tokenType:"Bearer",tokenEndpoint:"https://auth.example/token",resource:"https://old.example/mcp",registrationMode:"manual",updatedAt:new Date().toISOString()}));let calls=0;const server=startHttpProxy({mcps:{demo:{url:"https://new.example/mcp",oauth:{mode:"proxy"}}},vault,loopbackToken:"local",fetcher:async()=>{calls++;return new Response("bad");}});try{expect((await fetch(`http://127.0.0.1:${server.port}/mcp/demo`,{headers:{authorization:"Bearer local"}})).status).toBe(401);expect(calls).toBe(0);}finally{server.stop(true);await rm(file,{force:true});}});
  test("rejects oversized request bodies while streaming ingestion",async()=>{const vault=makeVaultService(path.join(os.tmpdir(),`proxy-limit-${crypto.randomUUID()}`),generateVaultKey());const server=startHttpProxy({mcps:{demo:{url:"https://mcp.example"}},vault,loopbackToken:"auth",fetcher:async()=>new Response("unexpected")});try{const body=new Uint8Array(10*1024*1024+1);const response=await fetch(`http://127.0.0.1:${server.port}/mcp/demo`,{method:"POST",headers:{authorization:"Bearer auth"},body});expect(response.status).toBe(413);}finally{server.stop(true);}});
  test("refreshes an OAuth token once after an upstream 401", async () => {
    let mcpCalls = 0; let refreshCalls = 0; let port = 0;
    const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/token") { refreshCalls += 1; return Response.json({ access_token: "fresh-token", refresh_token: "refresh-2", token_type: "Bearer", expires_in: 3600 }); }
      mcpCalls += 1; return request.headers.get("authorization") === "Bearer fresh-token" ? new Response("ok") : new Response("unauthorized", { status: 401 });
    } }); port = upstream.port!;
    const directory = await mkdtemp(path.join(os.tmpdir(), "trousse-refresh-")); const vault = makeVaultService(path.join(directory, "vault"), generateVaultKey());
    await Effect.runPromise(vault.setOAuthToken("demo", { accessToken: "old-token", refreshToken: "refresh", tokenType: "Bearer", expiresAt: new Date(Date.now() + 60_000).toISOString(), tokenEndpoint: `http://127.0.0.1:${port}/token`, resource: `http://127.0.0.1:${port}/mcp`, registrationMode: "dcr", updatedAt: new Date().toISOString() }));
    const proxy = startHttpProxy({ mcps: { demo: { url: `http://127.0.0.1:${port}/mcp`, oauth: { mode: "proxy" } }, }, vault, loopbackToken: "local-token" });
    try { const response = await fetch(`http://127.0.0.1:${proxy.port}/mcp/demo`, { headers: { authorization: "Bearer local-token" } }); expect(response.status).toBe(200); expect(mcpCalls).toBe(2); expect(refreshCalls).toBe(1); }
    finally { proxy.stop(true); upstream.stop(true); await rm(directory, { recursive: true, force: true }); }
  });
});

describe("OAuth flow", () => {
  test("tries the OIDC path-appended discovery fallback for issuers with a path", async()=>{const called:string[]=[];const issuer="https://auth.example/tenant";const discovery=await discoverOAuth("https://mcp.example/resource",async(input)=>{const url=new URL(String(input));called.push(url.href);if(url.href==="https://mcp.example/resource")return new Response(null,{status:401});if(url.href==="https://mcp.example/.well-known/oauth-protected-resource/resource")return Response.json({resource:"https://mcp.example/resource",authorization_servers:[issuer]});if(url.href===`${issuer}/.well-known/openid-configuration`)return Response.json({issuer});return new Response("missing",{status:404});});expect(discovery.issuer).toBe(issuer);expect(called.slice(-3)).toEqual(["https://auth.example/.well-known/oauth-authorization-server/tenant","https://auth.example/.well-known/openid-configuration/tenant",`${issuer}/.well-known/openid-configuration`]);});
  test("discovers metadata, registers with PKCE, receives callback and stores tokens", async () => {
    const urls: string[] = []; let port = 0; let authUrl = "";
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => {
      const url = new URL(request.url); urls.push(url.pathname);
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") return Response.json({ resource: `http://127.0.0.1:${port}/mcp`, authorization_servers: [`http://127.0.0.1:${port}`] });
      if (url.pathname === "/.well-known/oauth-authorization-server") return Response.json({ issuer: `http://127.0.0.1:${port}`, code_challenge_methods_supported:["S256"], registration_endpoint: `http://127.0.0.1:${port}/register`, authorization_endpoint: `http://127.0.0.1:${port}/authorize`, token_endpoint: `http://127.0.0.1:${port}/token` });
      if (url.pathname === "/register") return Response.json({ client_id: "client-1" }, { status: 201 });
      if (url.pathname === "/token") return Response.json({ access_token: "access", refresh_token: "refresh", token_type: "Bearer", expires_in: 3600 });
      return new Response("Not found", { status: 404 });
    } }); port = server.port!;
    const directory = await mkdtemp(path.join(os.tmpdir(), "trousse-oauth-")); const vault = makeVaultService(path.join(directory, "vault"), generateVaultKey());
    try {
      const token = await authorizeOAuth("demo", `http://127.0.0.1:${port}/mcp`, vault, { callbackTimeoutMs: 1000, openAuthorizationUrl: async (url) => {
        authUrl = url; const parsed = new URL(url); const callback = new URL(parsed.searchParams.get("redirect_uri")!); callback.searchParams.set("state", parsed.searchParams.get("state")!); callback.searchParams.set("code", "auth-code"); await fetch(callback);
      } });
      if ("status" in token) throw new Error("unexpected OAuth fallback");
      expect(token.accessToken).toBe("access"); expect(new URL(authUrl).searchParams.get("code_challenge_method")).toBe("S256"); expect(urls).toContain("/register");
      const calls: string[] = []; const lease: RefreshLease = { acquire: async () => "lease", release: async (_id, t) => { calls.push(t); } };
      const refreshed = await ensureFreshToken("demo", vault, { lease, fetcher: async () => Response.json({ access_token: "fresh", token_type: "bEaReR", expires_in: 3600 }) }); expect(refreshed.accessToken).toBe("access");
      await Effect.runPromise(vault.setOAuthToken("demo", { ...token, expiresAt: new Date(0).toISOString() }));
      const renewed = await ensureFreshToken("demo", vault, { lease, fetcher: async () => Response.json({ access_token: "fresh", refresh_token: "refresh-2", token_type: "Bearer", expires_in: 3600 }) }); expect(renewed.accessToken).toBe("fresh"); expect(calls).toEqual(["lease"]);
    } finally { server.stop(true); await rm(directory, { recursive: true, force: true }); }
  });
  test("rejects promptly and closes callback listener when provider denies during a stalled browser open",async()=>{let port=0;const server=Bun.serve({hostname:"127.0.0.1",port:0,fetch:async(request)=>{const url=new URL(request.url);if(url.pathname==="/mcp")return new Response(null,{status:401});if(url.pathname==="/.well-known/oauth-protected-resource/mcp")return Response.json({resource:`http://127.0.0.1:${port}/mcp`,authorization_servers:[`http://127.0.0.1:${port}`]});if(url.pathname==="/.well-known/oauth-authorization-server")return Response.json({issuer:`http://127.0.0.1:${port}`,code_challenge_methods_supported:["S256"],client_id:"client",authorization_endpoint:`http://127.0.0.1:${port}/authorize`,token_endpoint:`http://127.0.0.1:${port}/token`});return new Response("missing",{status:404});}});port=server.port!;const started=Date.now();let callbackUrl="";try{await expect(authorizeOAuth("demo",`http://127.0.0.1:${port}/mcp`,makeVaultService(path.join(os.tmpdir(),`oauth-callback-${crypto.randomUUID()}`),generateVaultKey()),{callbackTimeoutMs:5000,openAuthorizationUrl:async(url)=>{const auth=new URL(url);const cb=new URL(auth.searchParams.get("redirect_uri")!);cb.searchParams.set("state",auth.searchParams.get("state")!);cb.searchParams.set("error","access_denied");callbackUrl=cb.toString();await fetch(cb);await new Promise<void>(()=>{});}})).rejects.toThrow("access_denied");expect(Date.now()-started).toBeLessThan(1500);await expect(fetch(callbackUrl)).rejects.toThrow();}finally{server.stop(true);}});
  test("does not refresh without a lease and returns a peer token", async()=>{const dir=await mkdtemp(path.join(os.tmpdir(),"trousse-lease-")),vault=makeVaultService(path.join(dir,"vault"),generateVaultKey());const old={accessToken:"old",refreshToken:"r",tokenType:"Bearer",expiresAt:new Date(0).toISOString(),tokenEndpoint:"https://auth.example/token",registrationMode:"dcr" as const,updatedAt:new Date().toISOString()};await Effect.runPromise(vault.setOAuthToken("demo",old));let calls=0;const result=await ensureFreshToken("demo",vault,{lease:{acquire:async()=>{await Effect.runPromise(vault.setOAuthToken("demo",{...old,accessToken:"peer",expiresAt:new Date(Date.now()+3600000).toISOString()}));return undefined;},release:async()=>{}},fetcher:async()=>{calls++;return Response.json({access_token:"bad"});}});expect(result.accessToken).toBe("peer");expect(calls).toBe(0);await rm(dir,{recursive:true,force:true});});
  test("uses a peer's replacement for a rejected credential and checks resource on every read",async()=>{const dir=await mkdtemp(path.join(os.tmpdir(),"trousse-rejected-")),vault=makeVaultService(path.join(dir,"vault"),generateVaultKey()),resource="https://mcp.example/resource";const old={accessToken:"old",refreshToken:"r",tokenType:"Bearer",expiresAt:new Date(Date.now()+60000).toISOString(),tokenEndpoint:"https://auth.example/token",resource,registrationMode:"dcr" as const,updatedAt:new Date().toISOString()};await Effect.runPromise(vault.setOAuthToken("demo",old));await Effect.runPromise(vault.setOAuthToken("demo",{...old,accessToken:"peer"}));let calls=0;const got=await ensureFreshToken("demo",vault,{rejectedAccessToken:"old",expectedResource:resource,fetcher:async()=>{calls++;return Response.json({access_token:"bad"});}});expect(got.accessToken).toBe("peer");expect(calls).toBe(0);await expect(ensureFreshToken("demo",vault,{expectedResource:"https://wrong.example/",force:true})).rejects.toThrow("different MCP resource");await rm(dir,{recursive:true,force:true});});
  test("does not overwrite a fresh authorization that arrives during refresh",async()=>{const dir=await mkdtemp(path.join(os.tmpdir(),"trousse-cas-")),vault=makeVaultService(path.join(dir,"vault"),generateVaultKey()),resource="https://mcp.example/resource";const old={accessToken:"old",refreshToken:"r",tokenType:"Bearer",expiresAt:new Date(0).toISOString(),tokenEndpoint:"https://auth.example/token",resource,registrationMode:"dcr" as const,updatedAt:new Date().toISOString()};await Effect.runPromise(vault.setOAuthToken("demo",old));try{const refreshed=await ensureFreshToken("demo",vault,{fetcher:async()=>{await Effect.runPromise(vault.setOAuthToken("demo",{...old,accessToken:"fresh-authorization",expiresAt:new Date(Date.now()+3600000).toISOString()}));return Response.json({access_token:"stale-refresh",token_type:"Bearer",expires_in:3600});}});expect(refreshed.accessToken).toBe("fresh-authorization");expect((await Effect.runPromise(vault.getOAuthToken("demo")))?.accessToken).toBe("fresh-authorization");}finally{await rm(dir,{recursive:true,force:true});}});
  test("preserves a replacement authorization reusing the same access token and rejects deleted tokens during refresh", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-cas-full-"));
    const vault = makeVaultService(path.join(dir, "vault"), generateVaultKey());
    const resource = "https://mcp.example/resource";
    const old = { accessToken: "same-token", refreshToken: "r1", tokenType: "Bearer", expiresAt: new Date(0).toISOString(), tokenEndpoint: "https://auth.example/token", resource, registrationMode: "dcr" as const, updatedAt: "2026-01-01T00:00:00.000Z" };
    await Effect.runPromise(vault.setOAuthToken("demo", old));
    try {
      const replacement = { ...old, refreshToken: "r2", expiresAt: new Date(Date.now() + 3600_000).toISOString(), updatedAt: "2026-01-01T00:01:00.000Z" };
      const kept = await ensureFreshToken("demo", vault, {
        fetcher: async () => {
          await Effect.runPromise(vault.setOAuthToken("demo", replacement));
          return Response.json({ access_token: "stale-refresh", refresh_token: "stale-r", token_type: "Bearer", expires_in: 3600 });
        },
      });
      expect(kept.refreshToken).toBe("r2");
      expect((await Effect.runPromise(vault.getOAuthToken("demo")))?.refreshToken).toBe("r2");

      await Effect.runPromise(vault.setOAuthToken("demo", old));
      await expect(ensureFreshToken("demo", vault, {
        fetcher: async () => {
          await Effect.runPromise(vault.deleteOAuthToken("demo"));
          return Response.json({ access_token: "resurrected", token_type: "Bearer", expires_in: 3600 });
        },
      })).rejects.toThrow("removed during refresh");
      expect(await Effect.runPromise(vault.getOAuthToken("demo"))).toBeUndefined();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  test("rejects unsupported or missing token response types and malformed expiry",async()=>{const dir=await mkdtemp(path.join(os.tmpdir(),"trousse-token-invalid-")),vault=makeVaultService(path.join(dir,"vault"),generateVaultKey()),resource="https://mcp.example/resource";const old={accessToken:"old",refreshToken:"r",tokenType:"Bearer",expiresAt:new Date(0).toISOString(),tokenEndpoint:"https://auth.example/token",resource,registrationMode:"dcr" as const,updatedAt:new Date().toISOString()};await Effect.runPromise(vault.setOAuthToken("demo",old));await expect(ensureFreshToken("demo",vault,{fetcher:async()=>Response.json({access_token:"new",token_type:"MAC",expires_in:10})})).rejects.toThrow("invalid");await expect(ensureFreshToken("demo",vault,{fetcher:async()=>Response.json({access_token:"new",expires_in:3600})})).rejects.toThrow("invalid");await expect(ensureFreshToken("demo",vault,{fetcher:async()=>Response.json({access_token:"new",token_type:"Bearer",expires_in:Infinity})})).rejects.toThrow("invalid");await rm(dir,{recursive:true,force:true});});
  test("returns a typed native fallback when DCR is forbidden", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ error: "invalid_client_metadata" }, { status: 403 }) });
    try { const result = await registerOAuthClient({ registration_endpoint: `http://127.0.0.1:${server.port}/register` }, "http://127.0.0.1:1234/callback"); expect("status" in result && result.status).toBe("native-fallback"); }
    finally { server.stop(true); }
  });
});
