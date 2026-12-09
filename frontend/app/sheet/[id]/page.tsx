'use client';
import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import Workspace from '../../../components/Workspace';
import { request, requestJson } from '../../../lib/api';
import { useAuth } from '../../../lib/auth';

export default function SheetPage() {
  const { id } = useParams<{ id: string }>();
  const [authorized, setAuthorized] = useState(false);
  const [checking, setChecking] = useState(true);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [accessNotice, setAccessNotice] = useState('');
  const { user } = useAuth();
  const expired = useCallback(() => { setAuthorized(false); setError('Access expired. Enter the password again. Local edits are retained on this device.'); }, []);

  useEffect(() => {
    let active = true;
    void request(`/api/sheets/${id}/session`).then(() => { if (active) setAuthorized(true); }).catch(() => {}).finally(() => { if (active) setChecking(false); });
    return () => { active = false; };
  }, [id]);

  if (!/^[a-f0-9]{32}$/.test(id)) return <main className="card"><h1>Invalid sheet link</h1><a href="/">Home</a></main>;
  if (checking) return <main className="card">Checking access…</main>;
  if (authorized) return <Workspace id={id} expired={expired} initialNotice={accessNotice} />;
  return <main className="card">
    <a href="/">← Home</a><h1>Unlock sheet</h1>
    <form onSubmit={async event => {
      event.preventDefault(); setBusy(true); setError('');
      try {
        await request(`/api/sheets/${id}/access`, password);
        setPassword('');
        if (user) {
          try { await requestJson(`/api/sheets/${id}/join`, 'POST'); }
          catch (cause) { setAccessNotice(cause instanceof Error ? `Sheet unlocked, but membership could not be saved: ${cause.message}` : 'Sheet unlocked, but membership could not be saved.'); }
        }
        setAuthorized(true);
      }
      catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not unlock sheet'); }
      finally { setBusy(false); }
    }}>
      <label>Sheet password<input aria-label="Sheet password" type="password" required minLength={8} maxLength={128} autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} /></label>
      <button className="primary" disabled={busy}>{busy ? 'Checking…' : 'Unlock'}</button>
      {error && <p role="alert" className="error">{error}</p>}
    </form>
    <p className="hint">Authorized documents are cached in this browser for offline recovery. Avoid shared or public devices.</p>
  </main>;
}
