'use client';
import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import Workspace from '../../../components/Workspace';
import { requestJson } from '../../../lib/api';
import { useAuth } from '../../../lib/auth';
import SignInWall from '../../../components/SignInWall';

export default function SheetPage() {
  const { id } = useParams<{ id: string }>();
  const [authorized, setAuthorized] = useState(false);
  const [checking, setChecking] = useState(true);
  const [error, setError] = useState('');
  const { user, loading } = useAuth();
  const expired = useCallback(() => {
    setAuthorized(false);
    setError('Session expired. Please refresh to reconnect.');
  }, []);

  useEffect(() => {
    if (loading) return;
    if (!user) { setChecking(false); return; }
    let active = true;
    void requestJson(`/api/sheets/${id}/session`).then(() => {
      if (active) setAuthorized(true);
    }).catch(cause => {
      if (active) setError(cause instanceof Error ? cause.message : 'Could not access sheet');
    }).finally(() => {
      if (active) setChecking(false);
    });
    return () => { active = false; };
  }, [id, user, loading]);

  if (!/^[a-f0-9]{32}$/.test(id)) {
    return <main className="card"><h1>Invalid sheet link</h1><a href="/">Home</a></main>;
  }
  if (loading || checking) return <main className="card"><p>Checking access…</p></main>;
  if (!user) return <SignInWall message="Sign in with Google to access this sheet." />;
  if (authorized) return <Workspace id={id} expired={expired} initialNotice="" />;
  return (
    <main className="card">
      <a href="/">← Home</a>
      <h1>Access denied</h1>
      <p>{error || 'You do not have access to this sheet. Ask the owner to invite you.'}</p>
    </main>
  );
}
