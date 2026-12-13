'use client';
import { useState } from 'react';
import { requestJson } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import SignInWall from '../../components/SignInWall';

export default function CreateSheet() {
  const { user, loading } = useAuth();
  const [title, setTitle] = useState('');
  const [link, setLink] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  if (loading) return <main className="card"><p>Loading…</p></main>;
  if (!user) return <SignInWall message="Sign in with Google to create a new sheet." />;

  return (
    <main className="card">
      <a href="/">← Home</a>
      <h1>Create a sheet</h1>
      {link ? (
        <>
          <p>Share this link with collaborators. They will need to sign in with Google to access it.</p>
          <input aria-label="Shareable link" readOnly value={link} />
          <div className="actions">
            <button onClick={async () => {
              try { await navigator.clipboard.writeText(link); setCopied(true); }
              catch { setError('Copy the link from the field above.'); }
            }}>{copied ? 'Copied' : 'Copy link'}</button>
            <a className="button primary" href={link}>Open sheet</a>
          </div>
        </>
      ) : (
        <form onSubmit={async event => {
          event.preventDefault();
          setBusy(true);
          setError('');
          try {
            const result = await requestJson<{ path: string }>('/api/sheets', 'POST', { title: title.trim() || 'Untitled sheet' });
            setLink(`${window.location.origin}${result.path}`);
            setTitle('');
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Could not create sheet');
          } finally {
            setBusy(false);
          }
        }}>
          <label>
            Sheet name
            <input
              aria-label="Sheet name"
              type="text"
              maxLength={200}
              autoComplete="off"
              placeholder="Untitled sheet"
              value={title}
              onChange={event => setTitle(event.target.value)}
            />
          </label>
          <button className="primary" disabled={busy}>{busy ? 'Creating…' : 'Create sheet'}</button>
        </form>
      )}
      {error && <p role="alert" className="error">{error}</p>}
    </main>
  );
}
