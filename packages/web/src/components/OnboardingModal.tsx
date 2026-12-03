import { useEffect, useRef, useState } from "react";
import { useModalFocusTrap } from "../lib/use-modal-focus-trap";
import { api, type AdoptionResult, type DiscoveryResult, type ScopeId } from "../api";
import { adoptionKey, defaultAdoptionKeys } from "../lib/onboarding-selection";

interface Props {
  onClose: (adoptedScope?: ScopeId) => void;
  machine: { id: string; name: string } | undefined;
  isHub: boolean;
  hasExistingConfig: boolean;
}

type Scan =
  | { status: "loading" }
  | { status: "failed"; message: string }
  | { status: "ready"; result: DiscoveryResult };

export function OnboardingModal({ onClose, machine, isHub, hasExistingConfig }: Props) {
  const dialogRef = useRef<HTMLElement>(null);
  const [scan, setScan] = useState<Scan>({ status: "loading" });
  const [scanAttempt, setScanAttempt] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const machineScope = machine ? `machine:${machine.id}` as const : undefined;
  const [selectedScope, setSelectedScope] = useState<ScopeId>(isHub ? "shared" : machineScope ?? "shared");
  const scope: ScopeId = machineScope === selectedScope ? selectedScope : "shared";
  const [adoptionError, setAdoptionError] = useState("");
  const [adoptionResult, setAdoptionResult] = useState<(AdoptionResult & { requested: number }) | null>(null);
  const [adoptedScope, setAdoptedScope] = useState<ScopeId>();
  const [busy, setBusy] = useState(false);
  const close = () => { if (!busy) onClose(adoptedScope); };
  useModalFocusTrap(dialogRef, close);

  useEffect(() => {
    let active = true;
    void api.discover().then(result => {
      if (!active) return;
      setSelected(defaultAdoptionKeys(result));
      setScan({ status: "ready", result });
    }).catch(cause => {
      if (active) setScan({ status: "failed", message: cause instanceof Error ? cause.message : "Discovery failed." });
    });
    return () => { active = false; };
  }, [scanAttempt]);

  const scanAgain = () => {
    setScan({ status: "loading" });
    setAdoptionError("");
    setAdoptionResult(null);
    setScanAttempt(current => current + 1);
  };

  const toggle = (key: string) => {
    setAdoptionError("");
    setSelected(current => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const result = scan.status === "ready" ? scan.result : null;
  const items = result ? [
    ...result.skills.map(item => ({ ...item, kind: "skill" as const })),
    ...result.mcps.map(item => ({ ...item, kind: "mcp" as const })),
  ] : [];
  const hasAdoptableItems = items.some(item => !item.adopted);

  const adopt = async () => {
    if (busy || !result || adoptionResult) return;
    const payload = items.filter(item => !item.adopted && selected.has(adoptionKey(item.kind, item)))
      .map(({ id, kind, harness, targetId }) => ({ id, kind, harness, targetId, scope }));
    if (!payload.length) return;
    setBusy(true);
    setAdoptionError("");
    try {
      const outcome = await api.adopt(payload);
      if (!outcome.skipped.length && outcome.adopted.length === payload.length) {
        onClose(scope);
      } else {
        if (outcome.adopted.length) setAdoptedScope(scope);
        setAdoptionResult({ ...outcome, requested: payload.length });
      }
    } catch (cause) {
      setAdoptionError(cause instanceof Error ? cause.message : "Adoption failed.");
    } finally {
      setBusy(false);
    }
  };

  return <div className="overlay" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) close(); }}>
    <section ref={dialogRef} tabIndex={-1} className="drawer onboarding-drawer" role="dialog" aria-modal="true" aria-labelledby="onboarding-title">
      <div className="drawer-head">
        <h2 id="onboarding-title">Discover & adopt</h2>
        <button className="close-button" onClick={close} disabled={busy} aria-label="Close">×</button>
      </div>

      <div className="onboarding-intro">
        <p>Copy skills and MCP servers from your tools into Trousse so you can manage them here.</p>
        {hasExistingConfig && <p>Your existing Trousse settings stay in place.</p>}
      </div>

      {scan.status === "loading" && <div className="onboarding-loading" role="status"><span className="loader" />Checking for skills and MCP servers…</div>}
      {scan.status === "failed" && <div className="onboarding-message onboarding-error" role="alert">
        <strong>Couldn’t check your tool configs</strong>
        <p>{scan.message}</p>
        <button className="secondary-button" onClick={scanAgain}>Try discovery again</button>
      </div>}

      {result && <>
        <section className="onboarding-section" aria-labelledby="onboarding-items-title">
          <h3 id="onboarding-items-title">1. Choose what to adopt</h3>
          {items.length ? <>
            <p>{hasAdoptableItems ? "New items start selected. Already adopted items are shown for reference." : "Everything found is already managed by Trousse."}</p>
            {items.map(item => {
              const key = adoptionKey(item.kind, item);
              return <label className="adopt-item" key={key}>
                <input type="checkbox" checked={Boolean(item.adopted) || selected.has(key)} disabled={Boolean(item.adopted) || busy || Boolean(adoptionResult)}
                  onChange={() => toggle(key)} aria-label={`${item.name}, ${item.kind === "skill" ? "skill" : "MCP server"}, ${item.targetId ?? item.harness}${item.adopted ? ", already adopted" : ""}`} />
                <span className="onboarding-item-copy">
                  <strong>{item.name}</strong>
                  <small>{item.kind === "skill" ? "Skill" : "MCP server"} · {item.targetId ?? item.harness}</small>
                  <code>{item.path}</code>
                </span>
                {item.adopted && <span className="tag neutral">Already adopted</span>}
              </label>;
            })}
          </> : <div className="onboarding-message">
            <strong>No skills or MCP servers found</strong>
            <p>{result.harnesses.length
              ? "Add an item to one of the tools below, then scan again."
              : <>Trousse has no configured tool locations. Run <code>trousse init</code> {isHub ? "on the Hub host" : "for this workspace"} to detect supported tools, then scan again.</>}</p>
          </div>}
          {!hasAdoptableItems && !adoptionResult && <button className="secondary-button" onClick={scanAgain}>Scan again</button>}
          {result.harnesses.length > 0 && <details className="onboarding-sources">
            <summary tabIndex={0}>Tool locations checked</summary>
            <ul>{result.harnesses.map(harness => <li key={`${harness.id}:${harness.name}`}>
              <strong>{harness.name}</strong>
              {harness.path && <code>{harness.path}</code>}
              {!harness.available && <p>Location unavailable</p>}
              {harness.available && !harness.path && <p>No path reported</p>}
            </li>)}</ul>
          </details>}
        </section>

        {hasAdoptableItems && !adoptionResult && <section className="onboarding-section">
          {machine && machineScope ? <fieldset className="onboarding-destination" disabled={busy}>
            <legend>2. Choose a destination</legend>
            <div className="onboarding-scope-options">
              <label className="onboarding-scope-option">
                <input type="radio" name="adoption-scope" value={machineScope} checked={scope === machineScope} onChange={() => setSelectedScope(machineScope)} />
                <span><strong>{isHub ? "Hub host" : "This machine"}</strong><small>Save for {machine.name} only.</small></span>
              </label>
              <label className="onboarding-scope-option">
                <input type="radio" name="adoption-scope" value="shared" checked={scope === "shared"} onChange={() => setSelectedScope("shared")} />
                <span><strong>Shared</strong><small>Save in the workspace’s shared config for its machines to inherit.</small></span>
              </label>
            </div>
          </fieldset> : <>
            <h3>2. Save to Shared</h3>
            <p>Discovered items will go in the shared config for the workspace’s machines to inherit.</p>
          </>}
        </section>}
      </>}

      {adoptionError && <div className="onboarding-message onboarding-error" role="alert">
        <strong>Couldn’t adopt the selected items</strong>
        <p>{adoptionError} You can retry with your current selection.</p>
      </div>}
      {adoptionResult && <div className="onboarding-message" role="status">
        <strong>Adopted {adoptionResult.adopted.length} of {adoptionResult.requested} selected {adoptionResult.requested === 1 ? "item" : "items"}</strong>
        {adoptionResult.skipped.length > 0 && <ul>{adoptionResult.skipped.map((reason, index) => <li key={index}>{reason}</li>)}</ul>}
        <p>Scan again to refresh the list and review what can still be adopted.</p>
        <button className="secondary-button" onClick={scanAgain}>Scan again</button>
      </div>}

      <div className="drawer-foot onboarding-footer">
        <button className="quiet-button" onClick={close} disabled={busy}>{adoptionResult || adoptedScope ? "Done" : hasExistingConfig ? "Close" : "Skip for now"}</button>
        {hasAdoptableItems && !adoptionResult && <div>
          <p>Use <strong>Review &amp; apply</strong> when you’re ready to update your tools.</p>
          <button className="primary-button" disabled={busy || selected.size === 0} onClick={() => void adopt()}>
            {busy ? "Adopting…" : `Adopt ${selected.size} item${selected.size === 1 ? "" : "s"}`}
          </button>
        </div>}
      </div>
    </section>
  </div>;
}
