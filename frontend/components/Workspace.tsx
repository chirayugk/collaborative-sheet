'use client';
import { useEffect, useRef, useState } from 'react';
import * as Y from 'yjs';
import { IndexeddbPersistence } from 'y-indexeddb';
import AwayRecap from './AwayRecap';
import ShareSheet from './ShareSheet';
import { getAiStatus } from '../lib/ai';
import { SheetProvider, type ActivityUpdate, type Connection } from '../lib/provider';
import { requestJson } from '../lib/api';
import { useAuth } from '../lib/auth';
import Board, { type RemoteActivity } from './Board';
import PeerAvatar, { peerColor } from './PeerAvatar';

export default function Workspace({ id, expired, initialNotice = '' }: { id: string; expired: () => void; initialNotice?: string }) {
  const [doc, setDoc] = useState<Y.Doc | null>(null);
  const providerRef = useRef<SheetProvider | null>(null);
  const [connection, setConnection] = useState<Connection>({ status: 'Loading local copy', peers: [], users: [], activities: [], you: '', saved: false, error: '' });
  const [notice, setNotice] = useState(initialNotice);
  const [canInvite, setCanInvite] = useState(false);
  const [isMember, setIsMember] = useState(false);
  const [joining, setJoining] = useState(false);
  const [ai, setAi] = useState<{ remaining: number } | null>(null);
  const { user } = useAuth();

  useEffect(() => {
    let active = true;
    // AI controls appear only when the server has a key; without one the sheet is unchanged.
    void getAiStatus(id).then(status => { if (active) setAi(status.enabled ? { remaining: status.remaining } : null); }).catch(() => {});
    return () => { active = false; };
  }, [id]);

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

  // One entry per person, even when they have the sheet open in several tabs.
  const people: { key: string; name: string; picture: string | null; isYou: boolean; connections: string[] }[] = [];
  for (const peer of connection.peers) {
    const profile = connection.users.find(item => item.id === peer);
    const isYou = peer === connection.you || (!!user && profile?.user_id === user.id);
    const key = isYou && user ? user.id : profile?.user_id ?? peer;
    const existing = people.find(person => person.key === key);
    if (existing) { existing.connections.push(peer); continue; }
    people.push({
      key,
      name: (isYou && user?.name) || profile?.name || 'Collaborator',
      picture: isYou && user ? user.picture : profile?.picture ?? null,
      isYou,
      connections: [peer]
    });
  }
  const remoteActivities: RemoteActivity[] = connection.activities.flatMap(activity => {
    const person = people.find(item => item.connections.includes(activity.id));
    return person && !person.isYou ? [{ ...activity, name: person.name, color: peerColor(person.key) }] : [];
  });

  const header = <header className="workspace-header">
    <a href="/">Sheets</a>
    <strong>Shared sheet</strong>
    <span role="status" data-testid="connection">{connection.status} · {connection.saved ? 'Saved to server' : 'Not yet saved to server'}</span>
    <span>{people.length} connected</span>
    {connection.status === 'Connected' && <span className="live-tag" aria-label="Live collaboration status">LIVE</span>}
    <div className="peers">{people.map(person => {
      const activity = connection.activities.find(item => person.connections.includes(item.id));
      const action = activity?.action === 'editing' ? 'Editing' : activity?.action === 'moving' ? 'Moving' : 'Viewing';
      const label = activity ? `${action} ${activity.label.toLowerCase()}` : 'Connected';
      return <PeerAvatar key={person.key} name={person.name} picture={person.picture} color={peerColor(person.key)} title={`${person.name}${person.isYou ? ' (you)' : ''} · ${label}`} />;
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
    <AwayRecap sheetId={id} ai={ai !== null} />
    {doc ? <Board doc={doc} ai={ai} sheetId={id} header={header} activities={remoteActivities} onActivity={(activity: ActivityUpdate) => providerRef.current?.sendActivity(activity)} /> : <><div className="sheet-controls">{header}</div><p>Loading your local document…</p></>}
  </main>;
}
