import * as Y from 'yjs';
import { API } from './api';

export type Connection = {
  status: string;
  peers: string[];
  you: string;
  saved: boolean;
  error: string;
};

function encode(bytes: Uint8Array): string {
  let value = '';
  for (let i = 0; i < bytes.length; i += 8192) value += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(value);
}
function decode(value: string): Uint8Array {
  return Uint8Array.from(atob(value), c => c.charCodeAt(0));
}

export class SheetProvider {
  private socket?: WebSocket;
  private stopped = false;
  private ready = false;
  private attempt = 0;
  private sequence = 0;
  private revision = 0;
  private acknowledged = -1;
  private pending: Uint8Array[] = [];
  private inflight = new Map<number, number>();
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private batchTimer: ReturnType<typeof setInterval>;
  private state: Connection = { status: 'Connecting', peers: [], you: '', saved: false, error: '' };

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
      const url = new URL(`${API}/api/sheets/${this.id}/ws`, window.location.origin);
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
            this.pending = [];
            this.inflight.clear();
            this.send(Y.encodeStateAsUpdate(this.doc, decode(message.vector)));
          } else if (message.type === 'update') {
            Y.applyUpdate(this.doc, decode(message.data), this);
          } else if (message.type === 'ack') {
            const revision = this.inflight.get(message.seq);
            if (revision !== undefined) this.acknowledged = Math.max(this.acknowledged, revision);
            this.inflight.delete(message.seq);
          } else if (message.type === 'presence') {
            this.state.peers = message.peers;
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
        this.pending = [];
        this.inflight.clear();
        this.acknowledged = -1;
        this.state.peers = [];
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
    this.doc.off('update', this.onUpdate);
    this.socket?.close();
  }
}
