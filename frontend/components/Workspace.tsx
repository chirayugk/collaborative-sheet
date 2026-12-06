'use client';
import { useEffect, useRef, useState } from 'react';
import * as Y from 'yjs';
import { IndexeddbPersistence } from 'y-indexeddb';
import { SheetProvider, type ActivityUpdate, type Connection } from '../lib/provider';
import Board from './Board';

export default function Workspace({ id, expired }: { id: string; expired: () => void }) {
  const [doc, setDoc] = useState<Y.Doc | null>(null);
  const providerRef = useRef<SheetProvider | null>(null);
  const [connection, setConnection] = useState<Connection>({ status: 'Loading local copy', peers: [], activities: [], you: '', saved: false, error: '' });
  const [notice, setNotice] = useState('');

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
    <button onClick={async () => { try { await navigator.clipboard.writeText(window.location.href); setNotice('Link copied. Share the password separately.'); } catch { setNotice(window.location.href); } }}>Share link</button>
  </header>;

  return <main className="workspace">
    {(notice || connection.error) && <p className="notice" role="alert">{connection.error || notice}</p>}
    {doc ? <Board doc={doc} sheetId={id} header={header} activities={connection.activities.filter(activity => activity.id !== connection.you)} onActivity={(activity: ActivityUpdate) => providerRef.current?.sendActivity(activity)} /> : <><div className="sheet-controls">{header}</div><p>Loading your local document…</p></>}
  </main>;
}
