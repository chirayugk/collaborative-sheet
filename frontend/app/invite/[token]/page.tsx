'use client';
import { useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { requestJson } from '../../../lib/api';
import { GoogleSignInButton, useAuth } from '../../../lib/auth';

export default function InvitationPage() {
  const { token } = useParams<{ token: string }>();
  const { user, loading } = useAuth();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function accept() {
    setBusy(true);
    setError('');
    try {
      const result = await requestJson<{ path: string }>(`/api/invitations/${token}/accept`, 'POST');
      router.replace(result.path);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Invitation could not be accepted');
    } finally {
      setBusy(false);
    }
  }

  return <main className="card">
    <a href="/">← Home</a>
    <h1>Join a shared sheet</h1>
    {loading ? <p>Checking your account…</p> : user ? <>
      <p>Signed in as <strong>{user.email}</strong>. Accepting adds this sheet to your dashboard.</p>
      <button className="primary" disabled={busy} onClick={() => { void accept(); }}>{busy ? 'Joining…' : 'Accept invitation'}</button>
    </> : <>
      <p>Sign in with the Google account that received the invitation to continue.</p>
      <GoogleSignInButton />
    </>}
    {error && <p role="alert" className="error">{error}</p>}
  </main>;
}
