import asyncio
import base64
import hashlib
import json
import logging
import re
import smtplib
import time
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from uuid import uuid4
from fastapi import FastAPI, HTTPException, Request, Response, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from google.auth.exceptions import GoogleAuthError
from google.auth.transport.requests import Request as GoogleRequest
from google.oauth2 import id_token
from itsdangerous import BadSignature
from pydantic import ValidationError
from sqlalchemy import select, text
from starlette.concurrency import run_in_threadpool
from .auth import AUTH_COOKIE, auth_signer, auth_user_id, make_auth_token
from .collaboration import Hub, Peer, MAX_DOCUMENT
from .config import settings
from .database import Session, engine
from .mailer import send_invitation
from .models import Credential, ImageAsset, Invitation, Membership, Sheet, User
from .schemas import ClientActivity, ClientUpdate, GoogleCredential, InvitationInput, PasswordInput
from .security import authorized, check_password, cookie_name, hasher, limiter, require_origin, signer, throttle, token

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
    try:
        await hub.start()
        yield
    finally:
        await hub.stop()
        await engine.dispose()


app = FastAPI(title="Collaborative Sheet", lifespan=lifespan)
origins = settings.origins

app.add_middleware(
    CORSMiddleware,
    allow_origins=origins,
    allow_origin_regex=r"^https://collaborative-sheet(?:-[a-z0-9-]+)*\.vercel\.app/?$",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

@app.middleware("http")
async def request_limits(request: Request, call_next):
    if request.method == "POST":
        image_upload = request.url.path.startswith("/api/sheets/") and request.url.path.endswith("/images")
        google_auth = request.url.path == "/api/auth/google"
        body_limit = MAX_IMAGE_SIZE if image_upload else 16384 if google_auth else 4096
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
    response.set_cookie(
        cookie_name(sheet_id),
        token(sheet_id),
        max_age=settings.access_ttl_seconds,
        httponly=True,
        secure=settings.cookie_secure,
        samesite="none" if settings.cookie_secure else "lax",
        path=f"/api/sheets/{sheet_id}",
    )


def set_user_session(response: Response, user_id: str):
    response.set_cookie(
        AUTH_COOKIE,
        make_auth_token(user_id),
        max_age=settings.auth_ttl_seconds,
        httponly=True,
        secure=settings.cookie_secure,
        samesite="none" if settings.cookie_secure else "lax",
        path="/",
    )


async def current_user(request: Request) -> User | None:
    user_id = auth_user_id(request.cookies.get(AUTH_COOKIE))
    if user_id is None:
        return None
    async with Session() as db:
        return await db.get(User, user_id)


async def require_user(request: Request) -> User:
    user = await current_user(request)
    if user is None:
        raise HTTPException(401, "Sign in with Google to continue")
    return user


async def has_membership(user_id: str, sheet_id: str) -> bool:
    async with Session() as db:
        membership = await db.get(Membership, {"user_id": user_id, "sheet_id": sheet_id})
        return membership is not None


async def require_sheet_access(request: Request, sheet_id: str):
    if authorized(request.cookies.get(cookie_name(sheet_id)), sheet_id):
        return
    user = await current_user(request)
    if user is None or not await has_membership(user.id, sheet_id):
        raise HTTPException(401, "Unlock this sheet first")


def verify_google_credential(credential: str) -> dict:
    if not settings.google_client_id:
        raise HTTPException(503, "Google sign-in is not configured")
    claims = id_token.verify_oauth2_token(credential, GoogleRequest(), settings.google_client_id)
    if not claims.get("email_verified") or not claims.get("sub") or not claims.get("email"):
        raise ValueError("Google account must have a verified email address")
    return claims


@app.get("/api/health")
async def health():
    try:
        async with Session() as db:
            await db.execute(text("SELECT 1"))
        return {"status": "ok"}
    except Exception:
        raise HTTPException(503, "Database unavailable")


@app.post("/api/auth/google")
async def google_sign_in(payload: GoogleCredential, request: Request, response: Response):
    require_origin(request)
    throttle(request, "google-auth", 20)
    try:
        claims = await run_in_threadpool(verify_google_credential, payload.credential)
    except ValueError as exc:
        raise HTTPException(401, "Google sign-in could not be verified") from exc
    except GoogleAuthError as exc:
        log.exception("Google token verification failed")
        raise HTTPException(502, "Google sign-in verification is temporarily unavailable") from exc
    email = str(claims["email"]).strip().lower()
    picture = claims.get("picture")
    if not isinstance(picture, str) or len(picture) > 2048:
        picture = None
    async with Session.begin() as db:
        user = await db.scalar(select(User).where(User.google_sub == str(claims["sub"])))
        if user is None:
            user = await db.scalar(select(User).where(User.email == email))
        if user is None:
            user = User(id=uuid4().hex, google_sub=str(claims["sub"]), email=email, name=str(claims.get("name") or email)[:200], picture=picture)
            db.add(user)
        else:
            user.google_sub = str(claims["sub"])
            user.email = email
            user.name = str(claims.get("name") or email)[:200]
            user.picture = picture
        await db.flush()
        user_id = user.id
        user_data = {"id": user.id, "email": user.email, "name": user.name, "picture": user.picture}
    set_user_session(response, user_id)
    return user_data


@app.get("/api/auth/me")
async def auth_me(request: Request):
    user = await current_user(request)
    if user is None:
        return {"user": None}
    return {"user": {"id": user.id, "email": user.email, "name": user.name, "picture": user.picture}}


@app.post("/api/auth/logout")
async def auth_logout(request: Request, response: Response):
    require_origin(request)
    response.delete_cookie(AUTH_COOKIE, path="/", secure=settings.cookie_secure, httponly=True, samesite="none" if settings.cookie_secure else "lax")
    return {"ok": True}


@app.get("/api/sheets/mine")
async def my_sheets(request: Request):
    user = await require_user(request)
    async with Session() as db:
        rows = (await db.execute(
            select(Sheet, Membership.role)
            .join(Membership, Membership.sheet_id == Sheet.id)
            .where(Membership.user_id == user.id)
            .order_by(Sheet.created_at.desc())
        )).all()
    return {"sheets": [
        {"id": sheet.id, "path": f"/sheet/{sheet.id}", "created_at": sheet.created_at.isoformat(), "role": role}
        for sheet, role in rows
    ]}


@app.get("/api/sheets/{sheet_id}/permissions")
async def sheet_permissions(sheet_id: str, request: Request):
    valid_id(sheet_id)
    await require_sheet_access(request, sheet_id)
    user = await current_user(request)
    if user is None:
        return {"can_invite": False, "is_member": False}
    async with Session() as db:
        sheet = await db.get(Sheet, sheet_id)
        membership = await db.get(Membership, {"user_id": user.id, "sheet_id": sheet_id})
    return {
        "can_invite": sheet is not None and sheet.owner_id == user.id,
        "is_member": membership is not None,
    }


@app.post("/api/sheets/{sheet_id}/images", status_code=201)
async def upload_image(sheet_id: str, request: Request):
    valid_id(sheet_id)
    require_origin(request)
    await require_sheet_access(request, sheet_id)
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
    await require_sheet_access(request, sheet_id)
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
    user = await current_user(request)
    async with Session.begin() as db:
        db.add(Sheet(id=sheet_id, owner_id=user.id if user else None))
        await db.flush()
        db.add(Credential(sheet_id=sheet_id, password_hash=encoded))
        if user:
            db.add(Membership(sheet_id=sheet_id, user_id=user.id, role="owner"))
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
    await require_sheet_access(request, sheet_id)
    return {"ok": True}


@app.post("/api/sheets/{sheet_id}/join")
async def join_sheet(sheet_id: str, request: Request):
    valid_id(sheet_id)
    require_origin(request)
    throttle(request, "join", 30)
    user = await require_user(request)
    if not authorized(request.cookies.get(cookie_name(sheet_id)), sheet_id):
        raise HTTPException(401, "Unlock this sheet with its password before joining")
    async with Session.begin() as db:
        sheet = await db.get(Sheet, sheet_id)
        if sheet is None:
            raise HTTPException(404, "Sheet not found")
        membership = await db.get(Membership, {"user_id": user.id, "sheet_id": sheet_id})
        if membership is None:
            role = "owner" if sheet.owner_id is None else "editor"
            if sheet.owner_id is None:
                sheet.owner_id = user.id
            db.add(Membership(sheet_id=sheet_id, user_id=user.id, role=role))
    return {"ok": True}


@app.post("/api/sheets/{sheet_id}/invitations", status_code=201)
async def invite_to_sheet(sheet_id: str, payload: InvitationInput, request: Request):
    valid_id(sheet_id)
    require_origin(request)
    throttle(request, "invite", 20)
    user = await require_user(request)
    async with Session() as db:
        sheet = await db.get(Sheet, sheet_id)
        if sheet is None:
            raise HTTPException(404, "Sheet not found")
        if sheet.owner_id != user.id:
            raise HTTPException(403, "Only the sheet owner can invite collaborators")
        if payload.email == user.email:
            raise HTTPException(400, "You are already a member of this sheet")

    invitation_id = uuid4().hex
    raw_token = uuid4().hex
    invite_url = f"{settings.frontend_url.rstrip('/')}/invite/{raw_token}"
    async with Session.begin() as db:
        db.add(Invitation(
            id=invitation_id,
            sheet_id=sheet_id,
            email=payload.email,
            token_hash=hashlib.sha256(raw_token.encode()).hexdigest(),
            invited_by=user.id,
            expires_at=datetime.now(timezone.utc) + timedelta(days=7),
        ))
    try:
        await run_in_threadpool(send_invitation, payload.email, user.name, invite_url)
    except RuntimeError as exc:
        async with Session.begin() as db:
            await db.delete(await db.get(Invitation, invitation_id))
        raise HTTPException(503, str(exc)) from exc
    except (OSError, smtplib.SMTPException) as exc:
        async with Session.begin() as db:
            await db.delete(await db.get(Invitation, invitation_id))
        log.exception("Invitation email delivery failed")
        raise HTTPException(502, "Invitation email could not be sent") from exc
    return {"sent": True}


@app.post("/api/invitations/{invite_token}/accept")
async def accept_invitation(invite_token: str, request: Request):
    require_origin(request)
    throttle(request, "invite-accept", 20)
    user = await require_user(request)
    if not ID_PATTERN.fullmatch(invite_token):
        raise HTTPException(404, "Invitation not found")
    token_hash = hashlib.sha256(invite_token.encode()).hexdigest()
    now = datetime.now(timezone.utc)
    async with Session.begin() as db:
        invitation = await db.scalar(select(Invitation).where(Invitation.token_hash == token_hash).with_for_update())
        if invitation is None or invitation.accepted:
            raise HTTPException(404, "Invitation is invalid or has already been used")
        expires_at = invitation.expires_at
        if expires_at.tzinfo is None:
            expires_at = expires_at.replace(tzinfo=timezone.utc)
        if expires_at <= now:
            raise HTTPException(410, "This invitation has expired")
        if invitation.email != user.email:
            raise HTTPException(403, "Sign in with the Google account that received this invitation")
        invitation.accepted = True
        if await db.get(Membership, {"user_id": user.id, "sheet_id": invitation.sheet_id}) is None:
            db.add(Membership(sheet_id=invitation.sheet_id, user_id=user.id, role="editor"))
        sheet_id = invitation.sheet_id
    return {"sheet_id": sheet_id, "path": f"/sheet/{sheet_id}"}


@app.websocket("/api/sheets/{sheet_id}/ws")
async def websocket_endpoint(ws: WebSocket, sheet_id: str):
    value = ws.cookies.get(cookie_name(sheet_id))
    ip = ws.client.host if ws.client else "unknown"
    access_expiry = None
    if authorized(value, sheet_id):
        try:
            _, timestamp = signer.loads(value, max_age=settings.access_ttl_seconds, return_timestamp=True)
            access_expiry = timestamp.timestamp() + settings.access_ttl_seconds
        except BadSignature:
            pass
    else:
        user_token = ws.cookies.get(AUTH_COOKIE)
        user_id = auth_user_id(user_token)
        if user_id:
            try:
                _, timestamp = auth_signer.loads(user_token, max_age=settings.auth_ttl_seconds, return_timestamp=True)
                if await has_membership(user_id, sheet_id):
                    access_expiry = timestamp.timestamp() + settings.auth_ttl_seconds
            except BadSignature:
                pass
    if not ID_PATTERN.fullmatch(sheet_id) or not settings.origin_allowed(ws.headers.get("origin")) or access_expiry is None:
        await ws.close(code=1008)
        return
    if not limiter.allow(f"ws:{ip}", 120):
        await ws.close(code=1013)
        return
    await ws.accept()
    peer = Peer(ws, access_expiry)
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
                peer.rate_started, peer.messages, peer.activity_messages, peer.bytes_received = now, 0, 0, 0
            peer.bytes_received += len(raw)
            if peer.bytes_received > 8 * 1024 * 1024:
                await peer.close(1013)
                break
            payload = json.loads(raw)
            if isinstance(payload, dict) and payload.get("type") == "activity":
                peer.activity_messages += 1
                if peer.activity_messages > 60:
                    await peer.close(1013)
                    break
                activity = ClientActivity.model_validate(payload)
                peer.activity = activity.model_dump(exclude={"type"})
                await room.presence()
                continue
            peer.messages += 1
            if peer.messages > 240:
                await peer.close(1013)
                break
            message = ClientUpdate.model_validate(payload)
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
