import { useEffect, useRef, useState } from "react";
import { api, ApiError, type EffectiveConfig, type Inventory, type TargetMapping } from "../api";
import { useModalFocusTrap } from "../lib/use-modal-focus-trap";

type Tab = "effective" | "targets";
interface Props {
  inventory: Inventory;
  machineId?: string;
  onClose: () => void;
  onRefresh: () => Promise<void>;
  onOpenApply: () => void;
}

export function OperationsDrawer({ inventory, machineId, onClose, onRefresh, onOpenApply }: Props) {
  const [tab, setTab] = useState<Tab>("effective");
  const [effective, setEffective] = useState<EffectiveConfig | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [editing, setEditing] = useState<{ id: string; current: TargetMapping; config: string; skills: string } | null>(null);
  const [reviewed, setReviewed] = useState(false);
  const effectiveRequest = useRef(0);
  const dialogRef = useRef<HTMLElement>(null);
  useModalFocusTrap(dialogRef, onClose);

  const refreshEffective = async () => {
    const request = ++effectiveRequest.current;
    setLoading(true);
    setEffective(null);
    setError("");
    try {
      const scope = await api.effective(machineId);
      if (request === effectiveRequest.current) setEffective(scope);
    } catch (cause) {
      if (request === effectiveRequest.current) setError(cause instanceof Error ? cause.message : "Effective configuration is unavailable.");
    } finally {
      if (request === effectiveRequest.current) setLoading(false);
    }
  };
  useEffect(() => { void refreshEffective(); }, [machineId, inventory.revision]);

  const refreshTargets = async () => {
    setBusy(true); setError(""); setNotice("");
    try {
      const result = await api.targets.refresh();
      await onRefresh();
      setNotice(result.added.length ? `Added ${result.added.length} detected target${result.added.length === 1 ? "" : "s"}: ${result.added.map(target => target.id).join(", ")}.` : "No new targets found. Existing target paths were kept.");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not refresh targets."); }
    finally { setBusy(false); }
  };

  useEffect(() => {
    if (!editing) return;
    const saved = inventory.targets[editing.id];
    if (saved?.adapter === editing.current.adapter && saved.config === editing.current.config && saved.skills === editing.current.skills) return;
    setEditing(null);
    setReviewed(false);
    setNotice("The saved target paths changed. Open Remap to review the latest paths.");
  }, [editing, inventory.targets]);

  const changedPaths = editing ? {
    ...(editing.config.trim() !== editing.current.config ? { config: editing.config.trim() } : {}),
    ...(editing.skills.trim() !== editing.current.skills ? { skills: editing.skills.trim() } : {}),
  } : {};
  const saveRemap = async () => {
    if (!editing || !Object.keys(changedPaths).length || !reviewed) return;
    setBusy(true); setError(""); setNotice("");
    try {
      await api.targets.remap(editing.id, changedPaths, { config: editing.current.config, skills: editing.current.skills, adapter: editing.current.adapter });
      setNotice(`Updated paths for ${editing.id}.`);
      setEditing(null); setReviewed(false); await onRefresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Target remap failed.");
      setReviewed(false);
      if (cause instanceof ApiError && cause.code === "target_mapping_changed") {
        setEditing(null);
        await onRefresh();
      }
    }
    finally { setBusy(false); }
  };

  const targets = Object.entries(inventory.targets).map(([id, target]) => ({ ...target, id: target.id ?? id }));
  const targetOwner = inventory.targetMachineId ?? inventory.localMachine;
  const effectiveMachine = machineId ?? targetOwner;
  return <div className="overlay" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <section ref={dialogRef} tabIndex={-1} className="drawer operations-drawer" role="dialog" aria-modal="true" aria-labelledby="operations-title">
      <div className="drawer-head"><div><p className="eyebrow">Workspace operations</p><h2 id="operations-title">Effective config & targets</h2></div><button className="close-button" onClick={onClose} aria-label="Close">×</button></div>
      <div className="drawer-tabs" role="tablist" aria-label="Workspace operations"><button role="tab" aria-selected={tab === "effective"} className={tab === "effective" ? "active" : ""} onClick={() => setTab("effective")}>Effective config</button><button role="tab" aria-selected={tab === "targets"} className={tab === "targets" ? "active" : ""} onClick={() => setTab("targets")}>Target paths</button></div>
      {tab === "effective" ? <div className="operations-content">
        <div className="operations-summary"><div><strong>Resolved configuration</strong><small>Shared values merged with machine overrides for <code>{effectiveMachine}</code>. Credential-like values are redacted.</small></div><button className="quiet-button" onClick={() => void refreshEffective()} disabled={loading}>{loading ? "Refreshing…" : "Refresh"}</button></div>
        <button className="secondary-button" onClick={() => { onClose(); onOpenApply(); }}>Review sync status and apply</button>
        {loading && <div className="loading-line">Resolving effective configuration…</div>}
        {!loading && error && <div className="load-error"><p>{error}</p><button className="secondary-button" onClick={() => void refreshEffective()}>Retry</button></div>}
        {!loading && effective?.machineId === effectiveMachine && <pre className="effective-json">{JSON.stringify({ machineId: effective.machineId, skills: effective.skills, mcps: effective.mcps }, null, 2)}</pre>}
        {!loading && effective?.machineId === effectiveMachine && !Object.keys(effective.skills).length && !Object.keys(effective.mcps).length && <div className="empty-state compact"><strong>No effective items</strong><p>Add skills or MCPs to this machine or the shared scope.</p></div>}
      </div> : inventory.mode === "hub" ? <div className="operations-content"><p>Open the local workbench on the machine that owns these paths to refresh or remap them.</p></div> : <div className="operations-content">
        <div className="operations-summary"><div><strong>Harness paths on <code>{targetOwner}</code></strong><small>Refreshing adds newly detected targets. Remapping can move managed files to a new location.</small></div><button className="secondary-button" disabled={busy} onClick={() => void refreshTargets()}>{busy ? "Working…" : "Refresh detected targets"}</button></div>
        {targets.length ? <div className="target-mapping-list">{targets.map(target => <article className="target-mapping-row" key={target.id}>
          <div className="target-mapping-copy"><strong>{target.label ?? target.id}</strong><small>{target.adapter}</small><small>Config <code>{target.config}</code></small><small>Skills <code>{target.skills}</code></small></div>
          <button className="quiet-button" disabled={busy} onClick={() => { setEditing({ id: target.id, current: target, config: target.config, skills: target.skills }); setReviewed(false); setError(""); }}>Remap</button>
        </article>)}</div> : <div className="empty-state compact"><strong>No targets configured</strong><p>Refresh detected targets to add harnesses found on this machine.</p></div>}
        {editing && <section className="target-remap-form" aria-label={`Remap ${editing.id}`}>
          <div className="panel-heading"><div><h3>Remap {editing.id}</h3><p>Paths must be absolute. Trousse will move owned files where safe.</p></div><button className="quiet-button" onClick={() => { setEditing(null); setReviewed(false); }}>Cancel</button></div>
          <label className="field-label">Harness config path<input value={editing.config} onChange={event => { setEditing({ ...editing, config: event.target.value }); setReviewed(false); }} /></label>
          <label className="field-label">Skills directory<input value={editing.skills} onChange={event => { setEditing({ ...editing, skills: event.target.value }); setReviewed(false); }} /></label>
          <div className="inline-note">Review paths: config <code>{editing.config.trim() || "(empty)"}</code>; skills <code>{editing.skills.trim() || "(empty)"}</code>.</div>
          <label className="confirm-plan"><input type="checkbox" checked={reviewed} disabled={!Object.keys(changedPaths).length || busy} onChange={event => setReviewed(event.target.checked)} /><span>I reviewed these path changes for <code>{editing.id}</code>.</span></label>
          <button className="primary-button" disabled={busy || !reviewed || !Object.keys(changedPaths).length || !editing.config.trim() || !editing.skills.trim()} onClick={() => void saveRemap()}>{busy ? "Saving paths…" : "Apply remap"}</button>
        </section>}
      </div>}
      {error && tab === "targets" && <p role="alert" className="error-text">{error}</p>}{notice && <p role="status" className="success-text">{notice}</p>}
      <div className="drawer-foot"><button className="quiet-button" onClick={onClose}>Close</button></div>
    </section>
  </div>;
}
