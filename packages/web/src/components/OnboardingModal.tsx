import { useEffect, useRef, useState } from "react";
import { useModalFocusTrap } from "../lib/use-modal-focus-trap";
import { api, type AdoptionResult, type DiscoveryResult, type ScopeId } from "../api";
import { groupAdoptionItems, selectedAdoptionItems, type AdoptionItem } from "../lib/onboarding-selection";

interface Props {
  onClose: (adoptedScope?: ScopeId) => void;
  machine: { id: string; name: string } | undefined;
  isHub: boolean;
  hasExistingConfig: boolean;
}

type Scan =
  | { status: "loading" }
  | { status: "failed"; message: string }
  | { status: "ready"; harnesses: DiscoveryResult["harnesses"]; items: AdoptionItem[] };

export function OnboardingModal({ onClose, machine, isHub, hasExistingConfig }: Props) {
  const dialogRef = useRef<HTMLElement>(null);
  const [scan, setScan] = useState<Scan>({ status: "loading" });
  const [scanAttempt, setScanAttempt] = useState(0);
  const machineScope = !isHub && machine ? `machine:${machine.id}` as const : undefined;
  const [selectedScope, setSelectedScope] = useState<ScopeId>(machineScope ?? "shared");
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
      setScan({ status: "ready", harnesses: result.harnesses, items: groupAdoptionItems(result) });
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

  const updateItem = (key: string, changes: Partial<Pick<AdoptionItem, "selected" | "source">>) => {
    setAdoptionError("");
    setScan(current => current.status === "ready" ? {
      ...current,
      items: current.items.map(item => item.key === key ? { ...item, ...changes } : item),
    } : current);
  };

  const result = scan.status === "ready" ? scan : null;
  const items = result?.items ?? [];
  const payload = selectedAdoptionItems(items, scope);
  const hasAdoptableItems = items.some(item => !item.adopted);

  const adopt = async () => {
    if (busy || !result || adoptionResult) return;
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
            {items.map(({ key, kind, source, sources, adopted, selected }) => {
              const itemLabel = `${source.name}, ${kind === "skill" ? "skill" : "MCP server"}`;
              const disabled = busy || Boolean(adoptionResult);
              return <div className="adopt-item" key={key}>
                <label className="adopt-item-main">
                  <input type="checkbox" checked={adopted || selected} disabled={adopted || disabled}
                    onChange={event => updateItem(key, { selected: event.target.checked })}
                    aria-label={adopted ? `${itemLabel}, already adopted` : itemLabel} />
                  <span className="onboarding-item-copy">
                    <strong>{source.name}</strong>
                    <small>{kind === "skill" ? "Skill" : "MCP server"} · {source.targetId ?? source.harness}</small>
                    <code>{source.path}</code>
                  </span>
                </label>
                {adopted ? <span className="tag neutral">Already adopted</span> : sources.length > 1 && (
                  <select className="adopt-source" aria-label={`Source for ${itemLabel}`}
                    value={source.targetId ?? source.harness} disabled={disabled}
                    onChange={event => {
                      const nextSource = sources[event.target.selectedIndex];
                      if (nextSource) updateItem(key, { source: nextSource });
                    }}>
                    {sources.map(option => {
                      const id = option.targetId ?? option.harness;
                      return <option key={id} value={id}>{id}</option>;
                    })}
                  </select>
                )}
              </div>;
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
            <ul>{result.harnesses.map(harness => <li key={harness.targetId ?? `${harness.id}:${harness.name}`}>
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
                <span><strong>This machine</strong><small>Save for {machine.name} only.</small></span>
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
          <button className="primary-button" disabled={busy || payload.length === 0} onClick={() => void adopt()}>
            {busy ? "Adopting…" : `Adopt ${payload.length} item${payload.length === 1 ? "" : "s"}`}
          </button>
        </div>}
      </div>
    </section>
  </div>;
}
