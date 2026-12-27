import * as Y from 'yjs';
import { API, WS_API } from './api';

export type Connection = {
  status: string;
  peers: string[];
  users: PeerUser[];
  activities: Activity[];
  you: string;
  saved: boolean;
  error: string;
};

export type PeerUser = { id: string; user_id: string; name: string; picture: string | null };

export type Activity = {
  id: string;
  x: number;
  y: number;
  selected: string | null;
  label: 'Text box' | 'Image' | 'Shape' | 'Drawing' | 'Canvas';
  action: 'viewing' | 'editing' | 'moving';
};
export type ActivityUpdate = Omit<Activity, 'id'>;

function encode(bytes: Uint8Array): string {
  let value = '';
  for (let i = 0; i < bytes.length; i += 8192) value += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(value);
}
function decode(value: string): Uint8Array {
  return Uint8Array.from(atob(value), c => c.charCodeAt(0));
}

function isPeerUser(value: unknown): value is PeerUser {
  if (!value || typeof value !== 'object') return false;
  const user = value as Partial<PeerUser>;
  return typeof user.id === 'string' && typeof user.user_id === 'string' && typeof user.name === 'string' &&
    (user.picture === null || typeof user.picture === 'string');
}

function isActivity(value: unknown): value is Activity {
  if (!value || typeof value !== 'object') return false;
  const activity = value as Partial<Activity>;
  return typeof activity.id === 'string' &&
    typeof activity.x === 'number' && Number.isFinite(activity.x) &&
    typeof activity.y === 'number' && Number.isFinite(activity.y) &&
    (activity.selected === null || typeof activity.selected === 'string') &&
    ['Text box', 'Image', 'Shape', 'Drawing', 'Canvas'].includes(activity.label ?? '') &&
    ['viewing', 'editing', 'moving'].includes(activity.action ?? '');
}

export class SheetProvider {
  private socket?: WebSocket;
  private stopped = false;
  private ready = false;
  private activityEnabled = false;
  private attempt = 0;
  private sequence = 0;
  private revision = 0;
  private acknowledged = -1;
  private pending: Uint8Array[] = [];
  private inflight = new Map<number, number>();
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private batchTimer: ReturnType<typeof setInterval>;
  private activityTimer?: ReturnType<typeof setTimeout>;
  private lastActivityAt = 0;
  private pendingActivity?: ActivityUpdate;
  private state: Connection = { status: 'Connecting', peers: [], users: [], activities: [], you: '', saved: false, error: '' };

  constructor(private id: string, private doc: Y.Doc, private report: (state: Connection) => void, private expired: () => void) {
    doc.on('update', this.onUpdate);
    this.batchTimer = setInterval(() => this.flush(), 50);
    void this.connect();
  }

  private emit() {
    this.report({ ...this.state, saved: this.ready && this.acknowledged >= this.revision && this.pending.length === 0 && this.inflight.size === 0 });
  }

  private onUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === this) return;
    this.revision++;
    if (this.ready) this.pending.push(update);
    // Offline edits already live in the Y.Doc and IndexedDB. Reconnect sends a diff.
    this.emit();
  };

  private send(update: Uint8Array) {
    if (!this.ready || this.socket?.readyState !== WebSocket.OPEN) return;
    const seq = ++this.sequence;
    this.inflight.set(seq, this.revision);
    this.socket.send(JSON.stringify({ type: 'update', seq, data: encode(update) }));
    this.emit();
  }

  sendActivity(activity: ActivityUpdate) {
    this.pendingActivity = activity;
    this.flushActivity();
  }

  private flushActivity() {
    if (!this.ready || !this.activityEnabled || !this.pendingActivity || !this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    const wait = Math.max(0, 200 - (Date.now() - this.lastActivityAt));
    if (wait) {
      if (!this.activityTimer) this.activityTimer = setTimeout(() => {
        this.activityTimer = undefined;
        this.flushActivity();
      }, wait);
      return;
    }
    const activity = this.pendingActivity;
    this.pendingActivity = undefined;
    this.lastActivityAt = Date.now();
    this.socket.send(JSON.stringify({ type: 'activity', ...activity }));
  }

  private flush() {
    if (!this.ready || !this.pending.length || !this.socket || this.socket.bufferedAmount > 512 * 1024) return;
    const updates = this.pending;
    this.pending = [];
    this.send(Y.mergeUpdates(updates));
  }

  private retry() {
    if (this.stopped) return;
    const delay = Math.min(15000, 500 * 2 ** Math.min(this.attempt++, 5)) + Math.random() * 300;
    this.reconnectTimer = setTimeout(() => void this.connect(), delay);
  }

  private async connect() {
    if (this.stopped) return;
    this.state.status = 'Connecting';
    this.emit();
    try {
      const response = await fetch(`${API}/api/sheets/${this.id}/session`, { credentials: 'include', cache: 'no-store' });
      if (this.stopped) return;
      if (response.status === 401) {
        this.expired();
        return;
      }
      if (!response.ok) throw new Error('Session check failed');
      const session = await response.json().catch(() => ({}));
      if (this.stopped) return;
      const url = new URL(`${WS_API}/api/sheets/${this.id}/ws`, window.location.origin);
      if (typeof session.ticket === 'string') url.searchParams.set('ticket', session.ticket);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      const socket = new WebSocket(url);
      this.socket = socket;
      socket.onmessage = event => {
        if (this.stopped || socket !== this.socket) return;
        try {
          const message = JSON.parse(event.data);
          if (message.type === 'sync') {
            Y.applyUpdate(this.doc, decode(message.update), this);
            this.ready = true;
            this.attempt = 0;
            this.state.status = 'Connected';
            this.state.error = '';
            this.state.you = message.you;
            this.activityEnabled = Array.isArray(message.features) && message.features.includes('activity');
            this.pending = [];
            this.inflight.clear();
            this.send(Y.encodeStateAsUpdate(this.doc, decode(message.vector)));
            this.flushActivity();
          } else if (message.type === 'update') {
            Y.applyUpdate(this.doc, decode(message.data), this);
          } else if (message.type === 'ack') {
            const revision = this.inflight.get(message.seq);
            if (revision !== undefined) this.acknowledged = Math.max(this.acknowledged, revision);
            this.inflight.delete(message.seq);
          } else if (message.type === 'presence') {
            if (Array.isArray(message.peers) && message.peers.every((peer: unknown) => typeof peer === 'string')) this.state.peers = message.peers;
            // Sent only when someone joins or leaves; cursor messages omit it.
            if (Array.isArray(message.users)) this.state.users = message.users.filter(isPeerUser);
            if (Array.isArray(message.activities)) this.state.activities = message.activities.filter(isActivity);
          } else if (message.type === 'error') {
            this.state.error = message.message;
          }
          this.emit();
        } catch {
          this.state.error = 'Invalid synchronization message';
          socket.close();
        }
      };
      socket.onclose = event => {
        if (this.stopped || socket !== this.socket) return;
        this.ready = false;
        this.activityEnabled = false;
        this.pending = [];
        this.inflight.clear();
        this.acknowledged = -1;
        this.state.peers = [];
        this.state.users = [];
        this.state.activities = [];
        this.state.status = 'Offline — edits remain on this device';
        this.emit();
        if (event.code === 1009) {
          this.state.error = 'Document/update size limit reached. Export your local copy before resetting it.';
          this.emit();
          return;
        }
        this.retry();
      };
      socket.onerror = () => socket.close();
    } catch {
      if (!this.stopped) {
        this.state.status = 'Offline — reconnecting';
        this.emit();
        this.retry();
      }
    }
  }

  destroy() {
    this.stopped = true;
    clearInterval(this.batchTimer);
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.activityTimer);
    this.doc.off('update', this.onUpdate);
    this.socket?.close();
  }
}
