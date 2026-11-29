'use client';
import { useState } from 'react';
import { request } from '../../lib/api';

export default function CreateSheet() {
  const [password, setPassword] = useState('');
  const [link, setLink] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  return <main className="card">
    <a href="/">← Home</a><h1>Create a sheet</h1>
    {link ? <>
      <p>Share this link and send the password separately. Passwords cannot be recovered.</p>
      <input aria-label="Shareable link" readOnly value={link} />
      <div className="actions"><button onClick={async () => { try { await navigator.clipboard.writeText(link); setCopied(true); } catch { setError('Copy the link from the field above.'); } }}>{copied ? 'Copied' : 'Copy link'}</button><a className="button primary" href={link}>Open sheet</a></div>
    </> : <form onSubmit={async event => {
      event.preventDefault(); setBusy(true); setError('');
      try {
        const result = await request('/api/sheets', password);
        setLink(`${window.location.origin}${result.path}`); setPassword('');
      } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not create sheet'); }
      finally { setBusy(false); }
    }}>
      <label>Sheet password<input aria-label="Sheet password" type="password" minLength={8} maxLength={128} autoComplete="new-password" required value={password} onChange={event => setPassword(event.target.value)} /></label>
      <p className="hint">Use a long, unique passphrase. Every person with it has equal editing access.</p>
      <button className="primary" disabled={busy}>{busy ? 'Creating…' : 'Create sheet'}</button>
    </form>}
    {error && <p role="alert" className="error">{error}</p>}
  </main>;
}
