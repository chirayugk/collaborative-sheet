'use client';
import { useState } from 'react';
import { requestJson } from '../lib/api';

export default function ShareSheet({ id }: { id: string }) {
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  return <div className="share-sheet">
    <button type="button" onClick={() => { setOpen(!open); setMessage(''); }}>Share</button>
    {open && <form onSubmit={async event => {
      event.preventDefault();
      setBusy(true);
      setMessage('');
      try {
        await requestJson(`/api/sheets/${id}/invitations`, 'POST', { email });
        setEmail('');
        setMessage('Invitation email sent.');
      } catch (cause) {
        setMessage(cause instanceof Error ? cause.message : 'Invitation could not be sent.');
      } finally {
        setBusy(false);
      }
    }}>
      <label>Invite by email
        <input aria-label="Invite by email" type="email" autoComplete="email" required value={email} onChange={event => setEmail(event.target.value)} />
      </label>
      <button className="primary" disabled={busy}>{busy ? 'Sending…' : 'Send invitation'}</button>
      {message && <p role="status" className={message.includes('sent') ? 'hint' : 'error'}>{message}</p>}
    </form>}
  </div>;
}
