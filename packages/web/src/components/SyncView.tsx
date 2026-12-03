import { useEffect, useState, type FormEvent } from "react";
import { api, type SyncOverview } from "../api";

const errorMessage = (cause: unknown): string => cause instanceof Error ? cause.message : "Sync settings could not be updated.";

export function SyncView() {
  const [overview, setOverview] = useState<SyncOverview | null>(null);
  const [storePath, setStorePath] = useState("");
  const [hubUrl, setHubUrl] = useState("");
  const [inviteToken, setInviteToken] = useState("");
  const [machineId, setMachineId] = useState("");
  const [machineName, setMachineName] = useState("");
  const [confirmIdentityChange, setConfirmIdentityChange] = useState(false);
  const [allowInsecureRemote, setAllowInsecureRemote] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  const refresh = async () => {
    setLoading(true); setError("");
    try {
      const current = await api.sync.overview(); setOverview(current);
      setStorePath(current.mode === "folder" ? current.storePath ?? "" : current.folderPath ?? "");
      setMachineId(current.machineId ?? "");
      setAllowInsecureRemote(current.allowInsecureRemote === true);
      if (current.mode === "hub") setHubUrl(current.hubUrl ?? "");
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setLoading(false); }
  };
  useEffect(() => { void refresh(); }, []);

  const saveFolder = async (event?: FormEvent) => {
    event?.preventDefault(); setBusy(true); setError(""); setMessage("");
    try {
      const updated = await api.sync.folder(storePath.trim() || undefined);
      setOverview(updated); setStorePath(updated.storePath ?? ""); setMachineId(updated.machineId ?? "");
      setMessage(updated.staleCredentials ? "Folder mode was saved, but an old credential file could not be removed. Check permissions in your local Trousse state directory." : "Folder mode saved. Your files stay at their existing paths.");
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  };

  const join = async (event: FormEvent) => {
    event.preventDefault(); setBusy(true); setError(""); setMessage("");
    try {
      const changedIdentity = machineId !== overview?.machineId;
      const updated = await api.sync.joinHub({ hubUrl: hubUrl.trim(), inviteToken, machineId: machineId.trim(), ...(machineName.trim() ? { label: machineName.trim() } : {}), allowInsecureRemote });
      setOverview(updated); setMachineId(updated.machineId ?? machineId); setHubUrl(updated.hubUrl ?? hubUrl); setStorePath(updated.folderPath ?? ""); setInviteToken(""); setMachineName(""); setConfirmIdentityChange(false); setAllowInsecureRemote(updated.allowInsecureRemote === true);
      setMessage(isHubPeer ? "Peer credential updated. Start or restart the daemon to use it." : changedIdentity ? `Joined Hub as ${updated.machineId}. Restart Trousse to apply this Hub machine ID.` : "Hub connection saved. Restart Trousse to use the separate Hub cache.");
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  };

  const isHubPeer = overview?.role === "local" && overview.mode === "hub";
  const roleTitle = overview?.role === "hub" ? "Hub host" : isHubPeer ? "Hub peer" : "Folder";
  const machineIdValid = /^[a-z0-9][a-z0-9_-]{0,63}$/.test(machineId.trim());
  const identityChanged = Boolean(overview?.machineId && machineId.trim() !== overview.machineId);
  const currentState = overview?.role === "hub"
    ? "This instance hosts the Hub. Remote owners can manage peers, but sync settings stay local."
    : overview?.uiRestartRequired
      ? "Sync settings are saved. Restart the local Trousse UI and start or restart the daemon to apply the selected machine ID and store path."
      : overview?.daemonRunning && overview.restartRequired
      ? `The daemon is still running in ${overview.runtimeMode ?? "its previous"} mode. Restart the daemon and this UI to apply the saved settings.`
      : overview?.daemonRunning && overview.mode === "hub"
        ? overview.connectionState === "connected" ? "Connected to the Hub and syncing this machine's cache." : overview.connectionState === "connecting" ? "Connecting to the Hub; the daemon will retry automatically." : overview.connectionState === "disconnected" ? "Disconnected from the Hub; the daemon will retry automatically." : "Hub settings are saved, but connection status is not available yet."
        : overview?.daemonRunning ? "Folder mode is active in the daemon." : "The daemon is stopped. Saved settings take effect the next time it starts.";
  const stateTone = overview?.daemonRunning && !overview.uiRestartRequired && !overview.restartRequired && (overview.connectionState === "connected" || overview.mode === "folder") ? "ok" : overview?.uiRestartRequired || overview?.restartRequired || overview?.connectionState === "disconnected" ? "pending" : "neutral";

  return <section className="settings-view sync-view">
    <div className="scope-heading"><div><p className="eyebrow">Storage and connections</p><h1>Sync</h1><p className="muted">Choose a shared Folder store or connect this machine to a Hub.</p></div><button className="quiet-button" disabled={loading || busy} onClick={() => void refresh()}>Refresh status</button></div>
    {loading && <div className="loading-line">Reading sync settings…</div>}
    {overview && <>
      <section className={`sync-status-panel ${stateTone}`} aria-live="polite">
        <span className={`status-dot ${stateTone === "ok" ? "green" : stateTone === "pending" ? "amber" : "gray"}`} />
        <div><div className="sync-status-title"><strong>{roleTitle}</strong><span>{overview.machineId ? `Machine ${overview.machineId}` : "Local server"}</span></div><p>{currentState}</p></div>
      </section>

      {overview.role === "hub" ? <section className="settings-panel sync-readonly-panel"><h2>Hub server</h2><p>This remotely reachable page can manage Hub peers. Folder paths, cache paths, and peer credentials are available only in a machine's local Trousse UI.</p><code>trousse serve</code></section> : overview.mode === "folder" ? <>
        {overview.credentialsFilePresent && <p className="sync-credential-warning" role="status">An unused Hub credential file remains in local state. Run <code>trousse sync folder</code> again to remove it.</p>}
        <section className="settings-panel">
          <div className="panel-heading"><div><h2>Folder sync</h2><p>Use a local directory that another sync tool or machine can access.</p></div><span className="tag neutral">Current mode</span></div>
          <form onSubmit={event => void saveFolder(event)} className="sync-form">
            <label className="field-label">Folder store path<input value={storePath} onChange={event => setStorePath(event.target.value)} placeholder="/Users/you/.trousse/store" autoComplete="off" spellCheck={false} /></label>
            <p className="field-help">Changing this path does not move files. Existing store data stays where it is.</p>
            <button className="secondary-button" disabled={busy || !storePath.trim()}>{busy ? "Saving…" : "Save Folder path"}</button>
          </form>
        </section>
      </> : <>
        <section className="settings-panel sync-current-panel">
          <div className="panel-heading"><div><h2>Hub connection</h2><p>{overview.hubUrl}</p></div><span className={`tag ${overview.credentialsStored ? "green" : "amber"}`}>{overview.credentialsStored ? "Peer credential saved" : "Credential missing"}</span></div>
          <dl className="sync-details"><div><dt>Hub cache</dt><dd><code>{overview.cachePath}</code></dd></div>{overview.folderPath && <div><dt>Saved Folder path</dt><dd><code>{overview.folderPath}</code></dd></div>}</dl>
          {!overview.credentialsStored && <p className="error-text">The local peer credential is missing. Rejoin this Hub with a fresh invite.</p>}
        </section>
        <section className="settings-panel">
          <div className="panel-heading"><div><h2>Switch to Folder</h2><p>Return to your Folder store and its previous machine ID. The Hub cache stays in place.</p></div></div>
          <form onSubmit={event => void saveFolder(event)} className="sync-form">
            <label className="field-label">Folder store path<input value={storePath} onChange={event => setStorePath(event.target.value)} placeholder="/Users/you/.trousse/store" autoComplete="off" spellCheck={false} /></label>
            <button className="secondary-button" disabled={busy || !storePath.trim()}>{busy ? "Saving…" : "Use Folder mode"}</button>
          </form>
        </section>
      </>}
      {overview.role === "local" && <section className="settings-panel">
        <div className="panel-heading"><div><h2>{isHubPeer ? "Rejoin this Hub" : "Join a Hub"}</h2><p>{isHubPeer ? "Replace the saved peer credential with a fresh invite." : "Use an invite from the Hub owner to connect this machine."}</p></div></div>
        <form onSubmit={event => void join(event)} className="sync-form">
          {!isHubPeer && <>
            <label className="field-label">Hub URL<input type="url" value={hubUrl} onChange={event => setHubUrl(event.target.value)} placeholder="https://hub.example.com" autoComplete="url" spellCheck={false} /></label>
            <label className="field-label">Machine ID<input value={machineId} onChange={event => { setMachineId(event.target.value); setConfirmIdentityChange(false); }} placeholder="machine-id" autoComplete="off" spellCheck={false} aria-invalid={!machineIdValid} /></label>
            {!machineIdValid && <p className="error-text">Use a lowercase letter or number first, then up to 63 lowercase letters, numbers, hyphens, or underscores.</p>}
            {identityChanged && <label className="sync-checkbox"><input type="checkbox" checked={confirmIdentityChange} onChange={event => setConfirmIdentityChange(event.target.checked)} /><span>Use {machineId.trim()} as this machine's ID on the Hub</span></label>}
          </>}
          <label className="field-label">Display name (optional)<input value={machineName} onChange={event => setMachineName(event.target.value)} placeholder="This machine's name in the Hub" maxLength={128} autoComplete="off" /></label>
          <label className="field-label">Invite token<input type="password" value={inviteToken} onChange={event => setInviteToken(event.target.value)} placeholder="Paste the one-time invite token" autoComplete="off" spellCheck={false} /></label>
          <label className="sync-checkbox"><input type="checkbox" checked={allowInsecureRemote} onChange={event => setAllowInsecureRemote(event.target.checked)} /><span>Allow an HTTP Hub outside localhost</span></label>
          <p className="field-help">Remote Hub URLs should use HTTPS. Enable HTTP only for a trusted private network.</p>
          <button className="primary-button" disabled={busy || !hubUrl.trim() || !inviteToken.trim() || !machineIdValid || (identityChanged && !confirmIdentityChange)}>{busy ? "Joining Hub…" : isHubPeer ? "Rejoin Hub" : "Join Hub"}</button>
        </form>
      </section>}
    </>}
    {error && <p role="alert" className="error-text sync-message">{error}</p>}
    {message && <p role="status" className="success-text sync-message">{message}</p>}
    {overview?.role === "local" && (overview.uiRestartRequired || overview.restartRequired || (overview.mode === "hub" && !overview.daemonRunning)) && <section className="sync-cli-note">
      <strong>Apply saved settings</strong>
      <span>Start the peer with <code>trousse daemon start</code>. If the daemon is already running, stop it first with <code>trousse daemon stop</code>. Restart <code>trousse ui</code> to open the saved store.</span>
      <span>If you previously installed a login service with a fixed store or machine, reinstall it without those overrides.</span>
    </section>}
  </section>;
}
