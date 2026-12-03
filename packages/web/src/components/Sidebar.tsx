import type { Inventory } from "../api";
import { BrandMark } from "./BrandMark";

export type Section = "shared" | `machine:${string}` | "vault" | "doctor" | "peers" | "sync";
type NavIconName = "shared" | "machine" | "vault" | "doctor" | "peers" | "sync";
interface Props {
  inventory: Inventory | null;
  section: Section;
  onChange: (section: Section) => void;
}

function NavIcon({ name }: { name: NavIconName }) {
  const paths = {
    shared: <><path d="M3 5.5h10.5l2 2.5v8H3z" /><path d="M6 9h7M6 12h7" /></>,
    machine: <><rect x="3" y="3.5" width="12" height="9" rx="1.5" /><path d="M1.5 15.5h15M7 12.5l-.8 3M9 12.5l.8 3" /></>,
    vault: <><rect x="3" y="7" width="12" height="9" rx="1.5" /><path d="M5.5 7V5a3.5 3.5 0 0 1 7 0v2M8 11v2" /></>,
    doctor: <><path d="M9 2 15 4v4c0 3.5-2.3 5.7-6 8-3.7-2.3-6-4.5-6-8V4z" /><path d="m6.5 8 1.7 1.7L11.8 6" /></>,
    sync: <><path d="M3 7a6 6 0 0 1 10-2l2 2m0-4v4h-4M15 11a6 6 0 0 1-10 2l-2-2m0 4v-4h4" /></>,
    peers: <><circle cx="5" cy="5" r="2" /><circle cx="11" cy="5" r="2" /><circle cx="8" cy="12" r="2" /><path d="m6.2 6.7 1 3M9.8 6.7l-1 3M7 5h2" /></>,
  };
  return <svg viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>;
}
export function Sidebar({ inventory, section, onChange }: Props) {
  const item = (id: Section, label: string, icon: NavIconName, status?: string) => (
    <button
      key={id}
      className={`nav-item ${section === id ? "selected" : ""}`}
      aria-current={section === id ? "page" : undefined}
      onClick={() => onChange(id)}
    >
      <span className="nav-icon"><NavIcon name={icon} /></span>
      <span>{label}</span>
      {status && <span className={`status-dot ${status}`} aria-hidden="true" />}
    </button>
  );
  const scope = section === "shared" || section.startsWith("machine:") ? section : "";

  return (
    <aside className="sidebar">
      <div className="sidebar-header">
        <div className="brand"><BrandMark /><span>Trousse</span></div>
        <label className="mobile-machine-picker">
          Scope
          <select aria-label="Select workspace scope" value={scope} onChange={event => onChange(event.target.value as Section)}>
            <option value="" disabled>Choose scope</option>
            <option value="shared">Shared</option>
            {inventory?.machines.map(machine => (
              <option key={machine.id} value={`machine:${machine.id}`}>{machine.name}</option>
            ))}
          </select>
        </label>
      </div>
      <div className="nav-label">Library</div>
      <nav aria-label="Workspace navigation">{item("shared", "Shared", "shared")}</nav>
      <div className="nav-label machines-label">
        <span>Machines</span><span className="count">{inventory?.machines.length ?? 0}</span>
      </div>
      <nav aria-label="Machines">
        {inventory?.machines.map(machine => item(
          `machine:${machine.id}`, machine.name, "machine", machine.drifted ? "amber" : machine.online ? "green" : "gray",
        ))}
        {!inventory?.machines.length && <p className="nav-empty">Machines will appear here.</p>}
      </nav>
      <div className="nav-label management-label">Manage</div>
      <nav className="management-nav" aria-label="Management">
        {item("vault", "Vault & auth", "vault", inventory?.vaultUnlocked ? "green" : "amber")}
        {item("doctor", "Doctor", "doctor", (inventory?.doctorSummary.warnings ?? 0) > 0 ? "amber" : "green")}
        {item("peers", "Machines", "peers")}
        {item("sync", "Sync", "sync")}
      </nav>
      <div className="sidebar-bottom">
        <span className="connection-indicator" />
        {inventory?.mode === "hub" ? "Connected to Hub" : "Local workspace"}
        <span className="machine-id">{inventory?.localMachine ?? "Connecting…"}</span>
      </div>
    </aside>
  );
}
