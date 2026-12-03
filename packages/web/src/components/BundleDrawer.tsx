import { useRef, useState } from "react";
import { useModalFocusTrap } from "../lib/use-modal-focus-trap";

interface Props {
  mode: "export" | "import";
  onClose: () => void;
  onExport: (includeMachines: boolean) => Promise<void>;
  onImport: (bundle: unknown, overwrite: boolean) => Promise<void>;
}

export function BundleDrawer({ mode, onClose, onExport, onImport }: Props) {
  const [includeMachines, setIncludeMachines] = useState(true);
  const [overwrite, setOverwrite] = useState(false);
  const [bundle, setBundle] = useState<unknown>();
  const [fileName, setFileName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const fileRead = useRef(0);
  const dialogRef = useRef<HTMLElement>(null);
  useModalFocusTrap(dialogRef, onClose);

  const chooseFile = async (file?: File) => {
    const request = ++fileRead.current;
    setBundle(undefined); setFileName(""); setError("");
    if (!file) return;
    try {
      const parsed: unknown = JSON.parse(await file.text());
      if (request !== fileRead.current) return;
      setBundle(parsed); setFileName(file.name);
    } catch { if (request === fileRead.current) setError("Choose a valid Trousse bundle file."); }
  };
  const exportNow = async () => {
    setBusy(true); setError("");
    try { await onExport(includeMachines); onClose(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Bundle export failed."); }
    finally { setBusy(false); }
  };
  const importNow = async () => {
    if (bundle === undefined) return;
    if (overwrite && !window.confirm("Replace files in this store when the bundle contains the same paths?")) return;
    setBusy(true); setError("");
    try { await onImport(bundle, overwrite); setBundle(undefined); setFileName(""); onClose(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Bundle import failed."); }
    finally { setBusy(false); }
  };

  return <div className="overlay" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <section ref={dialogRef} tabIndex={-1} className="drawer bundle-drawer" role="dialog" aria-modal="true" aria-labelledby="bundle-title">
      <div className="drawer-head"><div><p className="eyebrow">Portable backup</p><h2 id="bundle-title">{mode === "export" ? "Export bundle" : "Import bundle"}</h2></div><button className="close-button" onClick={onClose} aria-label="Close">×</button></div>
      {mode === "export" ? <div className="bundle-content">
        <p className="muted">Download a configuration bundle with checksums. Trousse redacts recognized credentials from the download.</p>
        <label className="confirm-plan"><input type="checkbox" checked={includeMachines} onChange={event => setIncludeMachines(event.target.checked)} /><span>Include machine configurations and skills</span></label>
        <div className="inline-note">{includeMachines ? "The bundle includes shared and machine scopes." : "The bundle contains the shared scope only."}</div>
        <button className="primary-button" disabled={busy} onClick={() => void exportNow()}>{busy ? "Preparing bundle…" : "Download bundle"}</button>
      </div> : <div className="bundle-content">
        <p className="muted">Import a Trousse bundle into this store. Existing files are preserved unless you choose overwrite.</p>
        <label className="field-label">Bundle file<input type="file" disabled={busy} accept=".json,.trousse,application/json" onChange={event => void chooseFile(event.target.files?.[0])} /></label>
        {fileName && <p className="inline-note">Ready to import <code>{fileName}</code>.</p>}
        <label className="confirm-plan"><input type="checkbox" checked={overwrite} onChange={event => setOverwrite(event.target.checked)} /><span>Overwrite files already present in this store</span></label>
        {overwrite && <p className="warning-note">Matching store files will be replaced. This cannot be undone from the import dialog.</p>}
        <button className="primary-button" disabled={busy || bundle === undefined} onClick={() => void importNow()}>{busy ? "Importing…" : "Import bundle"}</button>
      </div>}
      {error && <p role="alert" className="error-text">{error}</p>}
      <div className="drawer-foot"><button className="quiet-button" onClick={onClose}>Close</button></div>
    </section>
  </div>;
}
