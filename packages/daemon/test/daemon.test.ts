import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { generateServiceManifest } from "../src/service";
import { TrousseDaemon } from "../src/daemon";
import { makeVaultService, generateVaultKey } from "@trousse/proxy";
import { XMLParser, XMLValidator } from "fast-xml-parser";

describe("user service manifests", () => {
  test("quotes special command arguments in native service formats", () => {
    const args = ["two words", 'a"quote', "\\backslash", "%h", "$HOME", "&<>"];
    const launch = generateServiceManifest({ platform: "darwin", homeDir: "/home/test", command: ["/opt/a&<>/daemon", ...args] }).contents;
    expect(launch).toContain("/opt/a&amp;&lt;&gt;/daemon"); expect(launch).toContain("two words"); expect(launch).toContain("a&quot;quote");
    const systemd = generateServiceManifest({ platform: "linux", homeDir: "/home/test", command: ["/opt/trousse daemon", ...args] }).contents;
    expect(systemd).toContain('"two words"'); expect(systemd).toContain('a\\"quote'); expect(systemd).toContain("%%h"); expect(systemd).toContain("$$HOME");
    const task = generateServiceManifest({ platform: "win32", homeDir: "C:/Users/test", command: ["C:/Program Files/a&<>.exe", ...args] }).contents;
    expect(task).toContain('xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"'); expect(task).toContain("a&amp;&lt;&gt;.exe"); expect(task).toContain("&quot;two words&quot;"); expect(task).toContain("&amp;&lt;&gt;");
  });
  test("generates all supported platform manifests", () => {
    expect(generateServiceManifest({ platform: "darwin", homeDir: "/home/test", command: ["/bin/echo", "test"] }).contents).toContain("dev.trousse.daemon");
    expect(generateServiceManifest({ platform: "linux", homeDir: "/home/test", command: ["/bin/echo", "test"] }).path).toContain("systemd");
    expect(generateServiceManifest({ platform: "win32", homeDir: "C:/Users/test", command: ["echo.exe", "test"] }).contents).toContain("TrousseDaemon");
  });
  test("validates Windows and macOS manifests as XML with expected structure",()=>{const win=generateServiceManifest({platform:"win32",homeDir:"C:/Users/test",command:["C:/Trousse.exe","arg"]}).contents;expect(XMLValidator.validate(win)).toBe(true);const w=new XMLParser({ignoreAttributes:false,attributeNamePrefix:"@_"}).parse(win);const task=w.Task;expect(task["@_xmlns"]).toBe("http://schemas.microsoft.com/windows/2004/02/mit/task");expect(task.Actions.Exec.Command).toBe("C:/Trousse.exe");expect(task.Actions.Exec.Arguments).toBe("arg");const mac=generateServiceManifest({platform:"darwin",homeDir:"/Users/test",command:["/opt/trousse","arg"]}).contents;expect(XMLValidator.validate(mac)).toBe(true);const m=new XMLParser().parse(mac);expect(m.plist.dict.key[0]).toBe("Label");expect(m.plist.dict.array.string).toEqual(["/opt/trousse","arg"]);});
  test("keeps systemd argument boundaries and rejects line injection",()=>{const contents=generateServiceManifest({platform:"linux",homeDir:"/home/test",command:["/opt/trousse","","'leading","%h","$HOME",'a"b',"a\\b","semi;colon"]}).contents;const line=contents.split("\n").find(x=>x.startsWith("ExecStart="))!;expect(line).toContain('""');expect(line).toContain('"\'leading"');expect(line).toContain('"%%h"');expect(line).toContain('"$$HOME"');expect(line).toContain('"a\\\"b"');expect(line).toContain('"a\\\\b"');expect(line).toContain('"semi;colon"');expect(()=>generateServiceManifest({platform:"linux",command:["/bin/echo","bad\nExecStart=/bin/sh"]})).toThrow("control characters");});
});
  test("leaves dollar signs in the systemd executable path literal",()=>{const line=generateServiceManifest({platform:"linux",homeDir:"/tmp",command:["/tmp/trousse$daemon","$HOME"]}).contents.split("\n").find(x=>x.startsWith("ExecStart="))!;expect(line).toBe('ExecStart="/tmp/trousse$daemon" "$$HOME"');});
  test.skipIf(process.platform !== "linux" || !Bun.which("systemd-analyze"))("accepts generated systemd unit with a dollar-sign executable path",async()=>{const dir=await mkdtemp(path.join(os.tmpdir(),"trousse-systemd-"));const executable=path.join(dir,"trousse$daemon");const unit=path.join(dir,"trousse.service");try{await writeFile(executable,"#!/bin/sh\nexit 0\n");await chmod(executable,0o755);const manifest=generateServiceManifest({platform:"linux",homeDir:dir,command:[executable,"$HOME"]});await writeFile(unit,manifest.contents);const proc=Bun.spawn(["systemd-analyze","verify","--user",unit],{stdout:"pipe",stderr:"pipe"});const [stdout,stderr,code]=await Promise.all([proc.stdout.text(),proc.stderr.text(),proc.exited]);expect(code,`${stdout}${stderr}`).toBe(0);}finally{await rm(dir,{recursive:true,force:true});}});
describe("daemon lifecycle", () => {
  test("writes state, serves health and removes state on stop", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-daemon-")); const vault = makeVaultService(path.join(dir, "vault.json"), generateVaultKey()); const daemon = new TrousseDaemon({ stateDir: dir, mcps: {}, vault });
    try {
      const [handle, concurrent] = await Promise.all([daemon.start(), daemon.start()]); expect(concurrent).toBe(handle); const state = JSON.parse(await readFile(handle.statePath, "utf8")); expect(state.port).toBe(handle.port); expect(state.proxyToken).toBe(handle.proxyToken);
      const response = await fetch(`http://127.0.0.1:${handle.port}/health`); expect(await response.json()).toEqual({ status: "ok", mcps: [] });
      await handle.stop(); await expect(readFile(handle.statePath, "utf8")).rejects.toThrow();
    } finally { await daemon.stop(); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);
  test("prevents a second daemon instance from replacing owned state",async()=>{const dir=await mkdtemp(path.join(os.tmpdir(),"trousse-daemon-owner-"));const vault=makeVaultService(path.join(dir,"vault"),generateVaultKey());const one=new TrousseDaemon({stateDir:path.join(dir,"state"),mcps:{},vault}),two=new TrousseDaemon({stateDir:path.join(dir,"state"),mcps:{},vault});try{const handle=await one.start();const original=await readFile(handle.statePath,"utf8");await expect(two.start()).rejects.toThrow("already owns");expect(await readFile(handle.statePath,"utf8")).toBe(original);await one.stop();}finally{await one.stop();await two.stop();await rm(dir,{recursive:true,force:true});}}, 15_000);
});
