import { useEffect, useState } from "react";
import { api, type Diagnostic } from "../api";

interface Props {
  machineId?: string;
}

export function DoctorView({ machineId }: Props) {
  const [diagnostics, setDiagnostics] = useState<readonly Diagnostic[]>([]);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const refresh = async () => {
    setLoading(true);
    setError("");
    try {
      const result = await api.doctor(machineId);
      setDiagnostics(result.diagnostics);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Diagnostics unavailable.");
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { void refresh(); }, [machineId]);

  return <section className="settings-view">
    <div className="scope-heading">
      <div><h1>Doctor</h1><p className="muted">Check paths, harnesses, and sync conflicts.</p></div>
    </div>
    <div className="diagnostic-summary">
      <span><strong>{diagnostics.filter(item => item.severity === "error").length}</strong> errors</span>
      <span><strong>{diagnostics.filter(item => item.severity === "warning").length}</strong> warnings</span>
      <span><strong>{diagnostics.filter(item => item.severity === "notice").length}</strong> notices</span>
      <button className="quiet-button" disabled={busy || loading} onClick={() => void refresh()}>Refresh report</button>
    </div>
    {error && <div className="load-error" role="alert"><p>{error}</p><button className="secondary-button" onClick={() => void refresh()}>Retry report</button></div>}
    <div className="diagnostics-list">
      {loading ? <div className="loading-line">Running diagnostics…</div> : diagnostics.map((item, index) => <article className="diagnostic-row" key={`${item.code ?? item.message}-${index}`}>
        <span className={`severity-icon ${item.severity}`}>{item.severity === "error" ? "×" : item.severity === "warning" ? "!" : "i"}</span>
        <div><div className="diagnostic-title"><strong>{item.code ?? item.message}</strong><span className={`tag ${item.severity === "error" ? "red" : item.severity === "warning" ? "amber" : "neutral"}`}>{item.severity}</span></div>
          {item.code && <p>{item.message}</p>}{item.path && <code>{item.path}</code>}{item.hint && <small>{item.hint}</small>}
        </div>
      </article>)}
      {!loading&&!error&&diagnostics.length === 0 && <div className="empty-state"><strong>No diagnostic findings</strong></div>}
    </div>
  </section>;
}
