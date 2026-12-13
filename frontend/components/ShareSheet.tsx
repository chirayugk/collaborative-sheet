'use client';
import { useState } from 'react';
import { requestJson } from '../lib/api';

export default function ShareSheet({ id }: { id: string }) {
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState('');

  return <div className="share-sheet">
    <button type="button" onClick={() => { setOpen(!open); setMessage(''); setLink(''); }}>Share</button>
    {open && <form onSubmit={async event => {
      event.preventDefault();
      setBusy(true);
      setMessage('');
      setLink('');
      try {
        const result = await requestJson<{ sent: boolean; invite_url?: string; reason?: string }>(`/api/sheets/${id}/invitations`, 'POST', { email });
        if (result.sent) {
          setMessage(`Invitation email sent to ${email}.`);
        } else if (result.invite_url) {
          setLink(result.invite_url);
          setMessage(`${result.reason ?? 'Email was not sent.'} Copy this link and send it to ${email} yourself:`);
        }
        setEmail('');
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
      {message && <p role="status" className={link || message.startsWith('Invitation email sent') ? 'hint' : 'error'}>{message}</p>}
      {link && <div className="invite-link">
        <input aria-label="Invitation link" readOnly value={link} onFocus={event => event.currentTarget.select()} />
        <button type="button" onClick={() => { void navigator.clipboard?.writeText(link).then(() => setMessage('Link copied. It only works for the invited Google account and expires in 7 days.')); }}>Copy link</button>
      </div>}
    </form>}
  </div>;
}
