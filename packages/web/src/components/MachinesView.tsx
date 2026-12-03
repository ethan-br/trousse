import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ID_PATTERN, normalizeMachineDisplayName } from "../../../core/src/schema";
import { api, ApiError, type Inventory, type MachineSummary } from "../api";

const machineIdInputPattern = String.raw`[a-z0-9][a-z0-9_\-]{0,63}`;
const shellQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;
const powershellQuote = (value: string): string => `'${value.replace(/['\u2018-\u201b]/g, quote => quote.repeat(2))}'`;

interface Props { inventory: Inventory; onRefresh: () => Promise<void> }

export function MachinesView({ inventory, onRefresh }: Props) {
  const [scopeId, setScopeId] = useState("");
  const [scopeName, setScopeName] = useState("");
  const [inviteId, setInviteId] = useState("");
  const [inviteName, setInviteName] = useState("");
  const [invite, setInvite] = useState<{ token: string; expiresAt: string; command: string; powershellCommand: string; loopback: boolean } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const writeInProgress = useRef(false);
  const localMachine = inventory.machines.find(machine => machine.id === inventory.localMachine);
  const machineScopes = inventory.machines.filter(machine => machine.kind === "scope");

  const runWrite = async (write: () => Promise<void>) => {
    if (writeInProgress.current) return;
    writeInProgress.current = true;
    setBusy(true);
    setError("");
    try { await write(); }
    catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) await onRefresh();
      throw cause;
    }
    finally {
      writeInProgress.current = false;
      setBusy(false);
    }
  };

  const addScope = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const id = scopeId.trim();
    const name = normalizeMachineDisplayName(scopeName);
    if (!ID_PATTERN.test(id) || !name) { setError("Enter a valid machine ID and display name."); return; }
    try {
      await runWrite(async () => {
        await api.machines.addScope(id, name, inventory.revision);
        setScopeId("");
        setScopeName("");
        await onRefresh();
      });
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Machine scope could not be added."); }
  };

  const createInvite = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const id = inviteId.trim();
    const name = normalizeMachineDisplayName(inviteName);
    if (!ID_PATTERN.test(id) || !name) { setError("Enter a valid machine ID and display name."); return; }
    try {
      await runWrite(async () => {
        setInvite(null);
        const result = await api.hub.invite(id);
        const hub = new URL(result.hubUrl ?? window.location.origin);
        const command = `trousse join ${shellQuote(hub.origin)} --token-stdin --machine ${shellQuote(id)} --label=${shellQuote(name)}`;
        const powershellCommand = `Read-Host 'Invite token' | trousse join ${powershellQuote(hub.origin)} --token-stdin --machine ${powershellQuote(id)} ${powershellQuote(`--label=${name}`)}`;
        const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(hub.hostname);
        setInvite({ ...result, command, powershellCommand, loopback });
      });
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Invite could not be created."); }
  };

  const rename = (machine: MachineSummary, displayName: string) => runWrite(async () => {
    if (inventory.mode === "hub") await api.hub.renamePeer(machine.id, displayName, machine.name);
    else await api.machines.renameScope(machine.id, displayName, inventory.revision);
    await onRefresh();
  });

  const revokePeer = async (machineId: string) => {
    try { await runWrite(async () => { await api.hub.revoke(machineId); await onRefresh(); }); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Could not revoke machine access."); }
  };

  return <section className="settings-view machine-management">
    <div className="scope-heading"><div><p className="eyebrow">Workspace setup</p><h1>Machines</h1><p className="muted">Give machines clear names while keeping their IDs and scopes stable.</p></div></div>
    {error && <p className="error-text" role="alert">{error}</p>}

    {inventory.mode === "folder" ? <>
      <section className="settings-panel machine-panel" aria-labelledby="local-registration-heading">
        <div className="panel-heading"><div><h2 id="local-registration-heading">Local registration</h2><p>Trousse uses this machine ID to find the settings for this install.</p></div></div>
        {localMachine ? <MachineNameEditor key={localMachine.id} machine={localMachine} disabled={busy} onSave={name => rename(localMachine, name)} /> : <p className="quiet-empty">The local machine registration is unavailable.</p>}
      </section>

      <section className="settings-panel machine-panel" aria-labelledby="machine-scopes-heading">
        <div className="panel-heading"><div><h2 id="machine-scopes-heading">Machine scopes</h2><p>A scope stores machine-specific settings. Use the same ID when you set up Trousse on that device with this folder.</p></div><span className="count-pill">{machineScopes.length}</span></div>
        <form className="machine-scope-form" onSubmit={event => void addScope(event)}>
          <label className="field-label">Machine ID<input value={scopeId} onChange={event => setScopeId(event.target.value)} maxLength={64} pattern={machineIdInputPattern} autoCapitalize="none" spellCheck={false} required placeholder="studio-laptop" /></label>
          <label className="field-label">Display name<input value={scopeName} onChange={event => setScopeName(event.target.value)} maxLength={128} required placeholder="Studio laptop" /></label>
          <button className="secondary-button" disabled={busy}>Add machine scope</button>
        </form>
        <div className="machine-list">
          {machineScopes.length ? machineScopes.map(machine => <MachineNameEditor key={machine.id} machine={machine} disabled={busy} descriptor="Machine scope" onSave={name => rename(machine, name)} />) : <p className="quiet-empty">No additional machine scopes yet.</p>}
        </div>
      </section>
    </> : <>
      <section className="settings-panel machine-panel" aria-labelledby="pair-machine-heading">
        <div className="panel-heading"><div><h2 id="pair-machine-heading">Pair another device</h2><p>Create a short-lived invite for a physical machine to join this Hub.</p></div></div>
        <form className="machine-scope-form hub-invite-form" onSubmit={event => void createInvite(event)}>
          <label className="field-label">Machine ID<input value={inviteId} onChange={event => setInviteId(event.target.value)} maxLength={64} pattern={machineIdInputPattern} autoCapitalize="none" spellCheck={false} required placeholder="studio-laptop" /></label>
          <label className="field-label">Display name<input value={inviteName} onChange={event => setInviteName(event.target.value)} maxLength={128} required placeholder="Studio laptop" /></label>
          <button className="secondary-button" disabled={busy}>Create invite</button>
        </form>
        {invite && <div className="pairing-instructions" role="status">
          {invite.loopback && <p>The Hub address below is local to this host. Use a Hub address reachable from the other device.</p>}
          <p>On the other device, run this command in a POSIX shell, paste the invite token, then press Enter and Ctrl+D. The token expires at {new Date(invite.expiresAt).toLocaleTimeString()}.</p>
          <code className="pairing-command">{invite.command}</code>
          <details className="pairing-powershell">
            <summary>Use PowerShell 7.3 or later</summary>
            <p>Run this command and paste the token when prompted.</p>
            <code className="pairing-command">{invite.powershellCommand}</code>
          </details>
          <label className="field-label invite-token-label">Invite token<input readOnly value={invite.token} onFocus={event => event.currentTarget.select()} aria-label="Invite token; select and copy" /></label>
          <p>After joining, run <code>trousse daemon start</code> to connect the device.</p>
        </div>}
      </section>
      <section className="settings-panel machine-panel" aria-labelledby="connected-machines-heading">
        <div className="panel-heading"><div><h2 id="connected-machines-heading">Connected machines</h2><p>Each connected machine has a physical registration and its own machine scope.</p></div><span className="count-pill">{inventory.machines.length}</span></div>
        <div className="machine-list">
          {inventory.machines.length ? inventory.machines.map(machine => <MachineNameEditor key={machine.id} machine={machine} disabled={busy} descriptor={machine.online ? "Online" : "Offline"} onSave={name => rename(machine, name)} trailing={<button type="button" className="remove-button" disabled={busy} onClick={() => void revokePeer(machine.id)}>Revoke access</button>} />) : <p className="quiet-empty">No machines have joined this Hub yet.</p>}
        </div>
      </section>
    </>}
  </section>;
}

function MachineNameEditor({ machine, descriptor, disabled, onSave, trailing }: { machine: MachineSummary; descriptor?: string; disabled: boolean; onSave: (name: string) => Promise<void>; trailing?: ReactNode }) {
  const [name, setName] = useState(machine.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { setName(machine.name); }, [machine.name]);
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (disabled) return;
    const displayName = normalizeMachineDisplayName(name);
    if (!displayName) { setError("Enter a display name up to 128 characters."); return; }
    setBusy(true); setError("");
    try { await onSave(displayName); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Machine name could not be saved."); }
    finally { setBusy(false); }
  };
  return <article className="machine-name-row">
    <div className="machine-id-block"><strong>{descriptor ?? (machine.kind === "local" ? "This install" : "Machine scope")}</strong><code>{machine.id}</code>{error && <small className="machine-row-error" role="alert">{error}</small>}</div>
    <form className="machine-name-form" onSubmit={event => void save(event)}>
      <label className="field-label">Display name<input value={name} onChange={event => setName(event.target.value)} maxLength={128} required /></label>
      <button className="secondary-button small" disabled={disabled || busy || name.trim() === machine.name}>{busy ? "Saving…" : "Save name"}</button>
      {trailing}
    </form>
  </article>;
}
