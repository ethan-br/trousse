import { useState, type FormEvent } from "react";
interface Props { onLogin: (passphrase: string) => Promise<void>; error?: string }
export function LoginGate({ onLogin, error }: Props) {
  const [passphrase, setPassphrase] = useState(""); const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => { event.preventDefault(); setBusy(true); try { await onLogin(passphrase); } finally { setBusy(false); } };
  return <main className="gate"><form className="gate-panel" onSubmit={submit}><span className="brand-mark large"><i /><i /><i /><i /></span><p className="eyebrow">Trousse Hub</p><h1>Welcome back</h1><p className="muted">Enter your Hub passphrase to open your shared workbench.</p><label className="field-label" htmlFor="passphrase">Passphrase</label><input id="passphrase" autoComplete="current-password" type="password" value={passphrase} onChange={e => setPassphrase(e.target.value)} required autoFocus /><button className="primary-button full" disabled={busy}>{busy ? "Connecting…" : "Continue"}</button>{error && <p className="error-text" role="alert">{error}</p>}</form></main>;
}
