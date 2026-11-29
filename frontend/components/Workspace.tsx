'use client';
import { useEffect, useState } from 'react';
import * as Y from 'yjs';
import { IndexeddbPersistence } from 'y-indexeddb';
import { SheetProvider, type Connection } from '../lib/provider';
import Board from './Board';

export default function Workspace({ id, expired }: { id: string; expired: () => void }) {
  const [doc, setDoc] = useState<Y.Doc | null>(null);
  const [connection, setConnection] = useState<Connection>({ status: 'Loading local copy', peers: [], you: '', saved: false, error: '' });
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
    }).catch(() => {
      if (disposed) return;
      setNotice('Local persistence is unavailable. Do not close this tab until the server confirms Saved.');
      setDoc(document);
      provider = new SheetProvider(id, document, setConnection, expired);
    });
    return () => {
      disposed = true;
      provider?.destroy();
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

  return <main className="workspace">
    <header className="workspace-header">
      <a href="/">Sheets</a>
      <strong>Shared sheet</strong>
      <span role="status" data-testid="connection">{connection.status} · {connection.saved ? 'Saved to server' : 'Not yet saved to server'}</span>
      <span>{connection.peers.length} connected</span>
      <div className="peers">{connection.peers.map(peer => <span key={peer} title={peer === connection.you ? `You (${peer})` : `Collaborator ${peer}`} style={{ background: `hsl(${parseInt(peer.slice(0, 4), 16) % 360} 65% 40%)` }}>{peer.slice(0, 2)}</span>)}</div>
      <button onClick={async () => { try { await navigator.clipboard.writeText(window.location.href); setNotice('Link copied. Share the password separately.'); } catch { setNotice(window.location.href); } }}>Share link</button>
    </header>
    {(notice || connection.error) && <p className="notice" role="alert">{connection.error || notice}</p>}
    {doc ? <Board doc={doc} sheetId={id} /> : <p>Loading your local document…</p>}
  </main>;
}
