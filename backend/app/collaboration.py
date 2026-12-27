import asyncio
import base64
import logging
import time
from dataclasses import dataclass, field
from uuid import uuid4
from fastapi import WebSocket
from pycrdt import Doc
from sqlalchemy import delete, select
from sqlalchemy.dialects.postgresql import insert
from .database import Session
from .models import Sheet, Snapshot, Update

log = logging.getLogger(__name__)
MAX_DOCUMENT = 2 * 1024 * 1024
MAX_ROOMS = 64
MAX_CLIENTS = 32


def encode(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


@dataclass(eq=False)
class Peer:
    ws: WebSocket
    expires_at: float
    user: dict = field(default_factory=dict)  # public profile: user_id, name, picture
    id: str = field(default_factory=lambda: uuid4().hex[:8])
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    alive: bool = True
    last_seq: int = 0
    rate_started: float = field(default_factory=time.monotonic)
    messages: int = 0
    activity_messages: int = 0
    bytes_received: int = 0
    activity: dict | None = None

    async def send(self, data: dict):
        if not self.alive:
            return
        try:
            async with self.lock:
                await asyncio.wait_for(self.ws.send_json(data), timeout=1.5)
        except Exception:
            await self.close(1013)

    async def close(self, code: int):
        self.alive = False
        try:
            await asyncio.wait_for(self.ws.close(code=code), timeout=0.5)
        except Exception:
            pass


@dataclass
class Room:
    id: str
    doc: Doc
    batches: int
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    peers: set[Peer] = field(default_factory=set)
    pending: list[tuple[Peer, int, bytes]] = field(default_factory=list)
    pending_bytes: int = 0
    touched: float = field(default_factory=time.monotonic)

    async def broadcast(self, message: dict):
        await asyncio.gather(*(peer.send(message) for peer in list(self.peers)))

    async def presence(self, roster: bool = False):
        """Broadcast cursors; include names and avatars only when the set of peers changes."""
        active = [peer for peer in self.peers if peer.alive]
        message = {
            "type": "presence",
            "peers": sorted(peer.id for peer in active),
            "activities": [{"id": peer.id, **peer.activity} for peer in active if peer.activity],
        }
        if roster:
            message["users"] = [{"id": peer.id, **peer.user} for peer in active if peer.user]
        await self.broadcast(message)


class Hub:
    def __init__(self):
        self.rooms: dict[str, Room] = {}
        self.lock = asyncio.Lock()
        self.task: asyncio.Task | None = None

    async def start(self):
        self.task = asyncio.create_task(self.run())

    async def stop(self):
        if self.task:
            self.task.cancel()
            try:
                await self.task
            except asyncio.CancelledError:
                pass
        for room in list(self.rooms.values()):
            async with room.lock:
                if room.pending:
                    await self.flush(room)
                await asyncio.gather(*(p.close(1012) for p in list(room.peers)))
        self.rooms.clear()

    async def join(self, sheet_id: str, peer: Peer) -> Room:
        async with self.lock:
            room = self.rooms.get(sheet_id)
            if room is None:
                if len(self.rooms) >= MAX_ROOMS:
                    raise ValueError("Server room capacity reached; retry shortly")
                async with Session() as db:
                    if not await db.get(Sheet, sheet_id):
                        raise ValueError("Sheet does not exist")
                    doc = Doc()
                    snapshot = await db.get(Snapshot, sheet_id)
                    after = 0
                    if snapshot:
                        doc.apply_update(snapshot.data)
                        after = snapshot.last_update_id
                    updates = (await db.scalars(select(Update).where(Update.sheet_id == sheet_id, Update.id > after).order_by(Update.id))).all()
                    for update in updates:
                        doc.apply_update(update.data)
                room = Room(sheet_id, doc, len(updates))
                self.rooms[sheet_id] = room
            async with room.lock:
                if len(room.peers) >= MAX_CLIENTS:
                    raise ValueError("This sheet has reached its 32-connection limit")
                room.peers.add(peer)
                room.touched = time.monotonic()
                await peer.send({"type": "sync", "update": encode(room.doc.get_update()), "vector": encode(room.doc.get_state()), "you": peer.id, "features": ["activity"]})
                await room.presence(roster=True)
            return room

    async def leave(self, room: Room, peer: Peer):
        async with room.lock:
            room.peers.discard(peer)
            room.touched = time.monotonic()
            await room.presence(roster=True)

    async def enqueue(self, room: Room, peer: Peer, seq: int, data: bytes):
        async with room.lock:
            if seq <= peer.last_seq:
                raise ValueError("Sequence numbers must increase")
            if len(room.pending) >= 256 or room.pending_bytes + len(data) > 8 * 1024 * 1024:
                raise ValueError("Server busy; reconnect to synchronize")
            peer.last_seq = seq
            room.pending.append((peer, seq, data))
            room.pending_bytes += len(data)
            room.touched = time.monotonic()

    async def flush(self, room: Room):
        # Caller owns the room lock. The durable document is never mutated before commit.
        batch = room.pending
        room.pending = []
        room.pending_bytes = 0
        if not batch:
            return
        old_state = room.doc.get_state()
        candidate = Doc()
        candidate.apply_update(room.doc.get_update())
        accepted: list[tuple[Peer, int]] = []
        try:
            for peer, seq, data in batch:
                # Roll back a malformed individual update without dropping valid siblings.
                before = candidate.get_update()
                try:
                    candidate.apply_update(data)
                    if len(candidate.get_update()) > MAX_DOCUMENT:
                        raise ValueError("Document size limit exceeded")
                    accepted.append((peer, seq))
                except Exception:
                    candidate = Doc()
                    candidate.apply_update(before)
                    await peer.send({"type": "error", "message": "Invalid CRDT update or 2 MiB document limit exceeded"})
                    await peer.close(1009)
            if not accepted:
                return
            delta = candidate.get_update(old_state)
            # State vectors omit deletes; never use only vector equality to detect no-ops.
            async with Session.begin() as db:
                item = Update(sheet_id=room.id, data=delta)
                db.add(item)
                await db.flush()
                if room.batches + 1 >= 100:
                    statement = insert(Snapshot).values(sheet_id=room.id, data=candidate.get_update(), last_update_id=item.id)
                    await db.execute(statement.on_conflict_do_update(index_elements=[Snapshot.sheet_id], set_={"data": statement.excluded.data, "last_update_id": item.id, "created_at": __import__("sqlalchemy").func.now()}))
                    await db.execute(delete(Update).where(Update.sheet_id == room.id, Update.id <= item.id))
            room.doc = candidate
            room.batches = (room.batches + 1) % 100
            await room.broadcast({"type": "update", "data": encode(delta)})
            await asyncio.gather(*(peer.send({"type": "ack", "seq": seq}) for peer, seq in accepted))
        except Exception:
            log.exception("Persistence failed for sheet %s; no success acknowledgement sent", room.id)
            await room.broadcast({"type": "error", "message": "Persistence unavailable. Local edits will retry after reconnect."})
            await asyncio.gather(*(peer.close(1013) for peer in list(room.peers)))
            # A commit may have succeeded even if its response was lost. Reload from PostgreSQL.
            self.rooms.pop(room.id, None)

    async def run(self):
        while True:
            await asyncio.sleep(0.04)
            try:
                async with self.lock:
                    for key, room in list(self.rooms.items()):
                        async with room.lock:
                            expired = [p for p in room.peers if time.time() >= p.expires_at]
                            await asyncio.gather(*(p.close(1008) for p in expired))
                            if room.pending:
                                await self.flush(room)
                            if not room.peers and not room.pending and time.monotonic() - room.touched > 60:
                                self.rooms.pop(key, None)
            except Exception:
                log.exception("Collaboration scheduler error")
