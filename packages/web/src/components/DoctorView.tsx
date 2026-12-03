import { useEffect, useState } from "react";
import { api, type Diagnostic } from "../api";

interface Props {
  machineId?: string;
  canVerify: boolean;
}

export function DoctorView({ machineId, canVerify }: Props) {
  const [diagnostics, setDiagnostics] = useState<readonly Diagnostic[]>([]);
  const [proxy, setProxy] = useState<Awaited<ReturnType<typeof api.doctor>>["proxy"]>();
  const [verification, setVerification] = useState<Awaited<ReturnType<typeof api.verify>>>();
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const refresh = async () => {
    setLoading(true);
    setError("");
    try {
      const result = await api.doctor(machineId);
      setDiagnostics(result.diagnostics);
      setProxy(result.proxy);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Diagnostics unavailable.");
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { void refresh(); }, [machineId]);

  const verify = async () => {
    setBusy(true);
    setError("");
    setVerification(undefined);
    try { setVerification(await api.verify(machineId)); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Verification failed."); }
    finally { setBusy(false); }
  };

  return <section className="settings-view">
    <div className="scope-heading">
      <div><h1>Doctor</h1><p className="muted">Check paths, harness capabilities, credentials, and sync conflicts.</p></div>
      {canVerify && <button className="primary-button" disabled={busy || loading} onClick={() => void verify()}>{busy ? "Verifying…" : "Run native verify"}</button>}
    </div>
    {!canVerify && <p className="muted">Run native verification from the local workbench on the target machine.</p>}
    {proxy && <p className="muted">{proxy.running ? `MCP proxy running on port ${proxy.port}` : "MCP proxy stopped. Start it with `trousse daemon start`."}</p>}
    {verification && <section className={`verify-banner ${verification.ok ? "ok" : "bad"}`} aria-label="Native verification results" role="status">
      <strong>{verification.results.some(row => row.status === "verified" || row.status === "failed")
        ? verification.ok ? "Native verification passed." : "Native verification found issues."
        : "No native checks ran."}</strong>
      {verification.results.length > 0 && <ul>{verification.results.map(row => <li key={row.targetId}>
        <strong>{row.targetId}</strong> · {row.status} · {row.message}
      </li>)}</ul>}
    </section>}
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
