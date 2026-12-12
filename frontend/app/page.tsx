'use client';
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import ShareSheet from '../components/ShareSheet';
import { requestJson } from '../lib/api';
import { useAuth } from '../lib/auth';

type DashboardSheet = { id: string; path: string; created_at: string; role: string };

export default function Home() {
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  const [sheets, setSheets] = useState<DashboardSheet[]>([]);
  const [loadingSheets, setLoadingSheets] = useState(false);
  const router = useRouter();
  const { user, loading } = useAuth();

  useEffect(() => {
    let active = true;
    if (!user) {
      setSheets([]);
      return;
    }
    setLoadingSheets(true);
    void requestJson<{ sheets: DashboardSheet[] }>('/api/sheets/mine').then(result => {
      if (active) setSheets(result.sheets);
    }).catch(cause => {
      if (active) setError(cause instanceof Error ? cause.message : 'Could not load your sheets');
    }).finally(() => {
      if (active) setLoadingSheets(false);
    });
    return () => { active = false; };
  }, [user]);

  function openSheet(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    try {
      const target = new URL(url, window.location.origin);
      const match = target.pathname.match(/^\/sheet\/([a-f0-9]{32})\/?$/);
      if (!match) throw new Error();
      router.push(`/sheet/${match[1]}`);
    } catch { setError('Enter a sheet URL ending in /sheet/ followed by its 32-character ID.'); }
  }

  return <main className="card dashboard">
    <h1>Your collaborative workspace</h1>
    <p>Create a canvas, invite collaborators by email, or reopen a sheet you have joined.</p>
    <div className="actions"><a className="button primary" href="/create">Create a sheet</a></div>
    {user ? <section aria-labelledby="sheets-heading">
      <h2 id="sheets-heading">Your sheets</h2>
      {loadingSheets ? <p>Loading your sheets…</p> : sheets.length ? <ul className="sheet-list">
        {sheets.map(sheet => <li key={sheet.id}>
          <div><strong>Shared sheet</strong><span className="hint">{sheet.role === 'owner' ? 'Owner' : 'Collaborator'}</span></div>
          <div className="actions">
            <a className="button primary" href={sheet.path}>Open</a>
            {sheet.role === 'owner' && <ShareSheet id={sheet.id} />}
          </div>
        </li>)}
      </ul> : <p className="hint">Your joined and created sheets will appear here.</p>}
    </section> : !loading && <p className="hint">Sign in with Google to keep a dashboard of sheets you create or join.</p>}
    <form onSubmit={openSheet}>
      <label>Open a shared link<input aria-label="Sheet URL" value={url} onChange={event => setUrl(event.target.value)} placeholder="https://sheet.example.com/sheet/…" required /></label>
      <button>Open sheet</button>
      {error && <p role="alert" className="error">{error}</p>}
    </form>
  </main>;
}
