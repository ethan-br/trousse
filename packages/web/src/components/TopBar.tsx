import type { Inventory } from "../api";
interface Props { inventory: Inventory | null; title: string; onApply: () => void; onExport: () => void; onImport: () => void; onDiscover: () => void }
export function TopBar({ inventory, title, onApply, onExport, onImport, onDiscover }: Props) {
  return <header className="topbar"><div className="breadcrumbs"><span>Workspace</span><span className="crumb-sep">/</span><strong>{title}</strong>{inventory && <span className="revision">Revision {inventory.revision.slice(0, 8)}</span>}</div><div className="top-actions"><button className="icon-button" aria-label="Discover and adopt" title="Discover and adopt" onClick={onDiscover}>⌕</button><button className="quiet-button" onClick={onExport}>Export</button><button className="quiet-button" onClick={onImport}>Import</button><button className="primary-button" onClick={onApply}><span>Review & apply</span><span aria-hidden="true">↗</span></button></div></header>;
}
