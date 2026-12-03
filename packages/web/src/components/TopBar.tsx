import type { Inventory } from "../api";

interface Props {
  inventory: Inventory | null;
  title: string;
  onApply: () => void;
  onExport: () => void;
  onImport: () => void;
  onDiscover: () => void;
  onOperations: () => void;
  canApply?: boolean;
}

export function TopBar({ inventory, title, onApply, onExport, onImport, onDiscover, onOperations, canApply = true }: Props) {
  return (
    <header className="topbar">
      <div className="breadcrumbs">
        <span>Workspace</span>
        <span className="crumb-sep" aria-hidden="true">/</span>
        <strong>{title}</strong>
        {inventory && <span className="revision">Revision {inventory.revision.slice(0, 8)}</span>}
      </div>
      <div className="top-actions">
        <button className="quiet-button" onClick={onDiscover}>Discover & adopt</button>
        <button className="quiet-button" onClick={onOperations}>Operations</button>
        <button className="quiet-button" onClick={onExport}>Export</button>
        <button className="quiet-button" onClick={onImport}>Import</button>
        <button className="primary-button" onClick={onApply} disabled={!canApply} title={!canApply ? "Machine scopes store settings. Apply from the registered machine." : undefined}>Review & apply</button>
      </div>
    </header>
  );
}
