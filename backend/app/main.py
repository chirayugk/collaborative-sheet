import asyncio
import base64
import json
import logging
import re
import time
from contextlib import asynccontextmanager
from uuid import uuid4
from fastapi import FastAPI, HTTPException, Request, Response, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from itsdangerous import BadSignature
from pydantic import ValidationError
from sqlalchemy import text
from starlette.concurrency import run_in_threadpool
from .collaboration import Hub, Peer, MAX_DOCUMENT
from .config import settings
from .database import Session, engine
from .models import Credential, ImageAsset, Sheet
from .schemas import ClientUpdate, PasswordInput
from .security import authorized, check_password, cookie_name, hasher, limiter, require_access, require_origin, signer, throttle, token

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
log = logging.getLogger(__name__)
hub = Hub()
hash_slots = asyncio.Semaphore(4)
ID_PATTERN = re.compile(r"^[a-f0-9]{32}$")
MAX_IMAGE_SIZE = 2 * 1024 * 1024
IMAGE_SIGNATURES = {
    "image/png": lambda data: data.startswith(b"\x89PNG\r\n\x1a\n"),
    "image/jpeg": lambda data: data.startswith(b"\xff\xd8\xff"),
    "image/webp": lambda data: len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP",
    "image/gif": lambda data: data.startswith((b"GIF87a", b"GIF89a")),
    "image/bmp": lambda data: data.startswith(b"BM"),
    "image/avif": lambda data: len(data) >= 12 and data[4:8] == b"ftyp" and (data[8:12] in (b"avif", b"avis") or b"avif" in data[12:32] or b"avis" in data[12:32]),
}


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Session advisory lock prevents accidentally running isolated in-memory hubs.
    guard = await engine.connect()
    lock_acquired = False
    hub_started = False
    try:
        for attempt in range(30):
            locked = await guard.scalar(text("SELECT pg_try_advisory_lock(734902148)"))
            if locked:
                lock_acquired = True
                await guard.commit()
                break
            await guard.rollback()
            if attempt < 29:
                await asyncio.sleep(1)
        if not lock_acquired:
            raise RuntimeError("Only one backend process may use this database. Stop other workers/replicas.")
        await hub.start()
        hub_started = True
        yield
    finally:
        if hub_started:
            await hub.stop()
        try:
            if lock_acquired:
                await guard.execute(text("SELECT pg_advisory_unlock(734902148)"))
                await guard.commit()
        except Exception:
            pass
        await guard.close()
        await engine.dispose()


app = FastAPI(title="Collaborative Sheet", lifespan=lifespan)
app.add_middleware(CORSMiddleware, allow_origins=settings.origins, allow_credentials=True, allow_methods=["GET", "POST"], allow_headers=["Content-Type"])


@app.middleware("http")
async def request_limits(request: Request, call_next):
    if request.method == "POST":
        image_upload = request.url.path.startswith("/api/sheets/") and request.url.path.endswith("/images")
        body_limit = MAX_IMAGE_SIZE if image_upload else 4096
        body = bytearray()
        async for chunk in request.stream():
            body.extend(chunk)
            if len(body) > body_limit:
                return Response("Request too large", status_code=413)
        request._body = bytes(body)
    response = await call_next(request)
    if request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store"
    response.headers["X-Content-Type-Options"] = "nosniff"
    return response


def valid_id(sheet_id: str):
    if not ID_PATTERN.fullmatch(sheet_id):
        raise HTTPException(404, "Sheet not found")


def set_access(response: Response, sheet_id: str):
    response.set_cookie(cookie_name(sheet_id), token(sheet_id), max_age=settings.access_ttl_seconds, httponly=True, secure=settings.cookie_secure, samesite="lax", path=f"/api/sheets/{sheet_id}")


@app.get("/api/health")
async def health():
    try:
        async with Session() as db:
            await db.execute(text("SELECT 1"))
        return {"status": "ok"}
    except Exception:
        raise HTTPException(503, "Database unavailable")


@app.post("/api/sheets/{sheet_id}/images", status_code=201)
async def upload_image(sheet_id: str, request: Request):
    valid_id(sheet_id)
    require_origin(request)
    require_access(request, sheet_id)
    throttle(request, "image-upload", 30)
    media_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    signature_check = IMAGE_SIGNATURES.get(media_type)
    if signature_check is None:
        raise HTTPException(415, "Use a PNG, JPEG, WebP, GIF, AVIF, or BMP image")
    data = await request.body()
    if not data:
        raise HTTPException(400, "Image file is empty")
    if len(data) > MAX_IMAGE_SIZE:
        raise HTTPException(413, "Image exceeds the 2 MiB limit")
    if not signature_check(data):
        raise HTTPException(415, "Image contents do not match the selected image format")
    image_id = uuid4().hex
    async with Session.begin() as db:
        if await db.get(Sheet, sheet_id) is None:
            raise HTTPException(404, "Sheet not found")
        db.add(ImageAsset(id=image_id, sheet_id=sheet_id, media_type=media_type, data=data))
    return {"id": image_id}


@app.get("/api/sheets/{sheet_id}/images/{image_id}")
async def get_image(sheet_id: str, image_id: str, request: Request):
    valid_id(sheet_id)
    require_access(request, sheet_id)
    if not ID_PATTERN.fullmatch(image_id):
        raise HTTPException(404, "Image not found")
    async with Session() as db:
        image = await db.get(ImageAsset, image_id)
    if image is None or image.sheet_id != sheet_id:
        raise HTTPException(404, "Image not found")
    return Response(content=image.data, media_type=image.media_type)


@app.post("/api/sheets", status_code=201)
async def create_sheet(payload: PasswordInput, request: Request, response: Response):
    require_origin(request)
    throttle(request, "create", 10)
    async with hash_slots:
        encoded = await run_in_threadpool(hasher.hash, payload.password)
    sheet_id = uuid4().hex
    async with Session.begin() as db:
        db.add(Sheet(id=sheet_id))
        await db.flush()
        db.add(Credential(sheet_id=sheet_id, password_hash=encoded))
    set_access(response, sheet_id)
    return {"id": sheet_id, "path": f"/sheet/{sheet_id}"}


@app.post("/api/sheets/{sheet_id}/access")
async def access(sheet_id: str, payload: PasswordInput, request: Request, response: Response):
    valid_id(sheet_id)
    require_origin(request)
    throttle(request, "access", 20)
    async with Session() as db:
        credential = await db.get(Credential, sheet_id)
    if not credential:
        raise HTTPException(401, "Invalid sheet or password")
    async with hash_slots:
        ok = await run_in_threadpool(check_password, credential.password_hash, payload.password)
    if not ok:
        raise HTTPException(401, "Invalid sheet or password")
    set_access(response, sheet_id)
    return {"ok": True}


@app.get("/api/sheets/{sheet_id}/session")
async def session(sheet_id: str, request: Request):
    valid_id(sheet_id)
    require_access(request, sheet_id)
    return {"ok": True}


@app.websocket("/api/sheets/{sheet_id}/ws")
async def websocket_endpoint(ws: WebSocket, sheet_id: str):
    value = ws.cookies.get(cookie_name(sheet_id))
    ip = ws.client.host if ws.client else "unknown"
    if not ID_PATTERN.fullmatch(sheet_id) or ws.headers.get("origin") not in settings.origins or not authorized(value, sheet_id):
        await ws.close(code=1008)
        return
    if not limiter.allow(f"ws:{ip}", 120):
        await ws.close(code=1013)
        return
    try:
        _, timestamp = signer.loads(value, max_age=settings.access_ttl_seconds, return_timestamp=True)
    except BadSignature:
        await ws.close(code=1008)
        return
    await ws.accept()
    peer = Peer(ws, timestamp.timestamp() + settings.access_ttl_seconds)
    room = None
    try:
        room = await hub.join(sheet_id, peer)
        while peer.alive:
            raw = await ws.receive_text()
            if len(raw) > 3 * 1024 * 1024:
                await peer.close(1009)
                break
            now = time.monotonic()
            if now - peer.rate_started >= 10:
                peer.rate_started, peer.messages, peer.bytes_received = now, 0, 0
            peer.messages += 1
            peer.bytes_received += len(raw)
            if peer.messages > 240 or peer.bytes_received > 8 * 1024 * 1024:
                await peer.close(1013)
                break
            message = ClientUpdate.model_validate_json(raw)
            data = base64.b64decode(message.data, validate=True)
            if len(data) > MAX_DOCUMENT:
                await peer.close(1009)
                break
            await hub.enqueue(room, peer, message.seq, data)
    except WebSocketDisconnect:
        pass
    except (ValueError, ValidationError, json.JSONDecodeError) as exc:
        await peer.send({"type": "error", "message": str(exc)[:200]})
        await peer.close(1008)
    except Exception:
        log.exception("WebSocket failed for sheet %s", sheet_id)
        await peer.close(1013)
    finally:
        peer.alive = False
        if room:
            await hub.leave(room, peer)
