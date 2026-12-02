import { useEffect, useRef, useState } from "react";
import { api, type DiscoveryResult, type ScopeId } from "../api";
import { groupAdoptionItems, selectedAdoptionItems, type AdoptionItem } from "../lib/onboarding-selection";
import { useModalFocusTrap } from "../lib/use-modal-focus-trap";

interface Props { onClose: () => void; defaultScope: ScopeId }

export function OnboardingModal({ onClose, defaultScope }: Props) {
  const dialogRef = useRef<HTMLElement>(null);
  useModalFocusTrap(dialogRef, onClose);
  const [discovery, setDiscovery] = useState<{ harnesses: DiscoveryResult["harnesses"]; items: AdoptionItem[] } | null>(null);
  const [scope, setScope] = useState(defaultScope);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const items = discovery?.items ?? [];
  const toAdopt = selectedAdoptionItems(items, scope);

  useEffect(() => {
    void api.discover().then(data => {
      setDiscovery({ harnesses: data.harnesses, items: groupAdoptionItems(data) });
    }).catch(cause => setError(cause instanceof Error ? cause.message : "Discovery failed."));
  }, []);

  const updateItem = (key: string, changes: Partial<Pick<AdoptionItem, "selected" | "source">>) => {
    setDiscovery(current => current && {
      ...current,
      items: current.items.map(item => item.key === key ? { ...item, ...changes } : item),
    });
  };

  const adopt = async () => {
    setBusy(true);
    try {
      await api.adopt(toAdopt);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Adoption failed.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="overlay" role="presentation" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <section ref={dialogRef} tabIndex={-1} className="drawer onboarding-drawer" role="dialog" aria-modal="true" aria-labelledby="onboarding-title">
        <div className="drawer-head">
          <div><p className="eyebrow">Bring your tools together</p><h2 id="onboarding-title">Discover & adopt</h2></div>
          <button className="close-button" onClick={onClose} aria-label="Close">×</button>
        </div>
        <p className="muted">Trousse found the following harnesses and unmanaged configuration on this machine.</p>
        <div className="discovery-section">
          <h3>Harnesses</h3>
          <div className="discovery-harnesses">
            {discovery?.harnesses.map(harness => (
              <div key={harness.name}>
                <span className={`status-dot ${harness.available ? "green" : "gray"}`} />
                <strong>{harness.name}</strong><code>{harness.path ?? "Not found"}</code>
              </div>
            ))}
          </div>
        </div>
        <div className="adopt-scope">
          <label className="field-label">
            Adopt selected items into
            <select value={scope} onChange={e => setScope(e.target.value as ScopeId)}>
              <option value="shared">Shared</option>
              <option value={defaultScope}>{defaultScope.startsWith("machine:") ? "This machine" : "Current machine"}</option>
            </select>
          </label>
        </div>
        <div className="discovery-section">
          <h3>Discovered items <span>{items.length}</span></h3>
          {items.map(({ key, kind, source, sources, adopted, selected }) => {
            const itemLabel = `${kind === "skill" ? "Skill" : "MCP server"} ${source.name}`;
            return (
              <div className="adopt-item" key={key}>
                <label className="adopt-item-main">
                  <input
                    type="checkbox"
                    aria-label={itemLabel}
                    checked={adopted || selected}
                    disabled={adopted || busy}
                    onChange={e => updateItem(key, { selected: e.target.checked })}
                  />
                  <span className="item-icon" aria-hidden="true">{kind === "skill" ? "✳" : "⌘"}</span>
                  <span className="adopt-item-copy">
                    <strong>{source.name}</strong>
                    <small title={source.path}><code>{source.path}</code></small>
                  </span>
                </label>
                {!adopted && sources.length > 1 ? (
                  <select
                    className="adopt-source"
                    aria-label={`Source for ${itemLabel}`}
                    value={source.targetId ?? source.harness}
                    disabled={busy}
                    onChange={e => {
                      const nextSource = sources[e.target.selectedIndex];
                      if (nextSource) updateItem(key, { source: nextSource });
                    }}
                  >
                    {sources.map(option => (
                      <option key={option.targetId ?? option.harness} value={option.targetId ?? option.harness}>
                        {option.targetId ?? option.harness}
                      </option>
                    ))}
                  </select>
                ) : <span className="tag neutral">{adopted ? "Already adopted" : source.targetId ?? source.harness}</span>}
              </div>
            );
          })}
          {discovery && items.length === 0 && <p className="quiet-empty">No unmanaged skills or MCP servers found.</p>}
        </div>
        {error && <p className="error-text" role="alert">{error}</p>}
        <div className="drawer-foot">
          <button className="quiet-button" onClick={onClose}>Close</button>
          <button className="primary-button" disabled={busy || toAdopt.length === 0} onClick={() => void adopt()}>
            {busy ? "Adopting…" : `Adopt ${toAdopt.length} ${toAdopt.length === 1 ? "item" : "items"}`}
          </button>
        </div>
      </section>
    </div>
  );
}
