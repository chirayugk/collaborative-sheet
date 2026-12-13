'use client';
import { useEffect, useState } from 'react';
import ShareSheet from '../components/ShareSheet';
import { requestJson } from '../lib/api';
import { GoogleSignInButton, useAuth } from '../lib/auth';

type DashboardSheet = { id: string; path: string; title: string; created_at: string; role: string };

function formatDate(iso: string) {
  return new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

export default function Home() {
  const [sheets, setSheets] = useState<DashboardSheet[]>([]);
  const [loadingSheets, setLoadingSheets] = useState(false);
  const [error, setError] = useState('');
  const { user, loading } = useAuth();

  useEffect(() => {
    if (!user) { setSheets([]); return; }
    let active = true;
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

  return (
    <main className="card dashboard">
      <h1>Collaborative Sheets</h1>

      {!loading && !user && (
        <section className="sign-in-prompt">
          <p>Sign in with Google to create sheets, invite collaborators, and access your dashboard.</p>
          <GoogleSignInButton />
        </section>
      )}

      {user && (
        <>
          <div className="actions">
            <a className="button primary" href="/create">+ Create a sheet</a>
          </div>

          <section aria-labelledby="sheets-heading">
            <h2 id="sheets-heading">Your sheets</h2>
            {loadingSheets ? (
              <p>Loading your sheets…</p>
            ) : sheets.length ? (
              <ul className="sheet-list">
                {sheets.map(sheet => (
                  <li key={sheet.id}>
                    <div>
                      <strong>{sheet.title || 'Untitled sheet'}</strong>
                      <span className="hint"> · {sheet.role === 'owner' ? 'Owner' : 'Collaborator'} · {formatDate(sheet.created_at)}</span>
                    </div>
                    <div className="actions">
                      <a className="button primary" href={sheet.path}>Open</a>
                      {sheet.role === 'owner' && <ShareSheet id={sheet.id} />}
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="hint">No sheets yet. Create one above or accept an invitation.</p>
            )}
          </section>
        </>
      )}

      {error && <p role="alert" className="error">{error}</p>}
    </main>
  );
}
