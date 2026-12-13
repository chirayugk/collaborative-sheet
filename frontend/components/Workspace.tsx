'use client';
import { useEffect, useRef, useState } from 'react';
import * as Y from 'yjs';
import { IndexeddbPersistence } from 'y-indexeddb';
import ShareSheet from './ShareSheet';
import { SheetProvider, type ActivityUpdate, type Connection } from '../lib/provider';
import { requestJson } from '../lib/api';
import { useAuth } from '../lib/auth';
import Board from './Board';

export default function Workspace({ id, expired, initialNotice = '' }: { id: string; expired: () => void; initialNotice?: string }) {
  const [doc, setDoc] = useState<Y.Doc | null>(null);
  const providerRef = useRef<SheetProvider | null>(null);
  const [connection, setConnection] = useState<Connection>({ status: 'Loading local copy', peers: [], activities: [], you: '', saved: false, error: '' });
  const [notice, setNotice] = useState(initialNotice);
  const [canInvite, setCanInvite] = useState(false);
  const [isMember, setIsMember] = useState(false);
  const [joining, setJoining] = useState(false);
  const { user } = useAuth();

  useEffect(() => {
    if (initialNotice) setNotice(initialNotice);
  }, [initialNotice]);

  useEffect(() => {
    let active = true;
    if (!user) {
      setCanInvite(false);
      setIsMember(false);
      return;
    }
    void requestJson<{ can_invite: boolean; is_member: boolean }>(`/api/sheets/${id}/permissions`).then(result => {
      if (active) setCanInvite(result.can_invite === true);
      if (active) setIsMember(result.is_member === true);
    }).catch(cause => {
      if (active) setNotice(cause instanceof Error ? cause.message : 'Could not load sharing permissions');
    });
    return () => { active = false; };
  }, [id, user]);

  useEffect(() => {
    let disposed = false;
    const document = new Y.Doc();
    const cache = new IndexeddbPersistence(`collaborative-sheet-v1-${id}`, document);
    let provider: SheetProvider | undefined;
    void cache.whenSynced.then(() => {
      if (disposed) return;
      setDoc(document);
      provider = new SheetProvider(id, document, setConnection, expired);
      providerRef.current = provider;
    }).catch(() => {
      if (disposed) return;
      setNotice('Local persistence is unavailable. Do not close this tab until the server confirms Saved.');
      setDoc(document);
      provider = new SheetProvider(id, document, setConnection, expired);
      providerRef.current = provider;
    });
    return () => {
      disposed = true;
      provider?.destroy();
      providerRef.current = null;
      void cache.destroy().finally(() => document.destroy());
    };
  }, [id, expired]);

  useEffect(() => {
    const handler = (event: BeforeUnloadEvent) => {
      if (!connection.saved) { event.preventDefault(); event.returnValue = ''; }
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [connection.saved]);

  const header = <header className="workspace-header">
    <a href="/">Sheets</a>
    <strong>Shared sheet</strong>
    <span role="status" data-testid="connection">{connection.status} · {connection.saved ? 'Saved to server' : 'Not yet saved to server'}</span>
    <span>{connection.peers.length} connected</span>
    {connection.status === 'Connected' && <span className="live-tag" aria-label="Live collaboration status">LIVE</span>}
    <div className="peers">{connection.peers.map(peer => {
      const activity = connection.activities.find(item => item.id === peer);
      const action = activity?.action === 'editing' ? 'Editing' : activity?.action === 'moving' ? 'Moving' : 'Viewing';
      const label = activity ? `${action} ${activity.label.toLowerCase()}` : 'Connected';
      return <span key={peer} title={`${peer === connection.you ? 'You' : 'Collaborator'} ${peer} · ${label}`} style={{ background: `hsl(${parseInt(peer.slice(0, 4), 16) % 360} 65% 40%)` }}>{peer.slice(0, 2)}</span>;
    })}</div>
    {user && !isMember && <button disabled={joining} onClick={async () => {
      setJoining(true);
      try {
        await requestJson(`/api/sheets/${id}/join`, 'POST');
        setIsMember(true);
        setNotice('Sheet saved to your dashboard.');
      } catch (cause) {
        setNotice(cause instanceof Error ? cause.message : 'Could not save this sheet to your dashboard.');
      } finally {
        setJoining(false);
      }
    }}>{joining ? 'Saving…' : 'Save to my sheets'}</button>}
    {canInvite && <ShareSheet id={id} />}
    <button onClick={async () => { try { await navigator.clipboard.writeText(window.location.href); setNotice('Password link copied. Use Share to email an invitation without sharing the password.'); } catch { setNotice(window.location.href); } }}>Copy password link</button>
  </header>;

  return <main className="workspace">
    {(notice || connection.error) && <p className="notice" role="alert">{connection.error || notice}</p>}
    {doc ? <Board doc={doc} sheetId={id} header={header} activities={connection.activities.filter(activity => activity.id !== connection.you)} onActivity={(activity: ActivityUpdate) => providerRef.current?.sendActivity(activity)} /> : <><div className="sheet-controls">{header}</div><p>Loading your local document…</p></>}
  </main>;
}
