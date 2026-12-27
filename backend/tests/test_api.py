import base64
import uuid
import pytest
from fastapi.testclient import TestClient
from pycrdt import Doc, Text
from sqlalchemy import create_engine, delete
from app.config import settings
from app.main import app
from app.models import ImageAsset, Sheet, User

ORIGIN = settings.origins[0]


@pytest.fixture(scope="module")
def client():
    with TestClient(app) as value:
        yield value


def until(ws, kind):
    for _ in range(30):
        message = ws.receive_json()
        if message["type"] == kind:
            return message
    raise AssertionError(f"No {kind} message")


def test_auth_persistence_and_ws(client):
    headers = {"Origin": ORIGIN}
    result = client.post("/api/sheets", json={"password": "a-strong-test-password"}, headers=headers)
    assert result.status_code == 201
    sheet_id = result.json()["id"]
    path = f"/api/sheets/{sheet_id}"
    try:
        assert client.get(path + "/session").status_code == 200
        assert client.post(path + "/access", json={"password": "wrong-password"}, headers=headers).status_code == 401
        document = Doc()
        document["test"] = Text("durable text")
        with client.websocket_connect(path + "/ws", headers=headers) as ws:
            assert until(ws, "sync")["update"]
            ws.send_json({"type": "update", "seq": 1, "data": base64.b64encode(document.get_update()).decode()})
            assert until(ws, "ack")["seq"] == 1
        with client.websocket_connect(path + "/ws", headers=headers) as ws:
            received = until(ws, "sync")
            restored = Doc()
            restored.apply_update(base64.b64decode(received["update"]))
            assert restored.get_update() == document.get_update()
        client.cookies.clear()
        assert client.get(path + "/session").status_code == 401
        with pytest.raises(Exception):
            with client.websocket_connect(path + "/ws", headers=headers):
                pass
        assert client.post(path + "/access", json={"password": "a-strong-test-password"}, headers=headers).status_code == 200
    finally:
        engine = create_engine(settings.database_url)
        with engine.begin() as connection:
            connection.execute(delete(Sheet).where(Sheet.id == sheet_id))
        engine.dispose()


def test_origin_and_validation(client):
    preflight = client.options(
        "/api/sheets",
        headers={
            "Origin": ORIGIN,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type",
        },
    )
    assert preflight.status_code == 200
    assert preflight.headers["access-control-allow-origin"] == ORIGIN
    vercel_origin = "https://collaborative-sheet-five.vercel.app"
    assert vercel_origin in settings.origins
    vercel_preflight = client.options(
        "/api/sheets",
        headers={
            "Origin": vercel_origin,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type",
        },
    )
    assert vercel_preflight.status_code == 200
    assert vercel_preflight.headers["access-control-allow-origin"] == vercel_origin
    preview_origin = "https://collaborative-sheet-bguiydbwb-chirayu-s-gk.vercel.app"
    preview_preflight = client.options(
        "/api/sheets",
        headers={
            "Origin": preview_origin,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type",
        },
    )
    assert preview_preflight.status_code == 200
    assert preview_preflight.headers["access-control-allow-origin"] == preview_origin
    assert client.post("/api/sheets", json={"password": "long-password"}, headers={"Origin": "https://evil.invalid"}).status_code == 403
    assert client.post("/api/sheets", json={"password": "short"}, headers={"Origin": ORIGIN}).status_code == 422
    assert client.post("/api/sheets", content="x" * 5000, headers={"Origin": ORIGIN}).status_code == 413
    assert client.get(f"/api/sheets/{uuid.uuid4().hex}/session").status_code == 401


def test_secure_access_cookie_allows_cross_site_hosting(client, monkeypatch):
    monkeypatch.setattr(settings, "cookie_secure", True)
    result = client.post("/api/sheets", json={"password": "a-strong-test-password"}, headers={"Origin": ORIGIN})
    assert result.status_code == 201
    sheet_id = result.json()["id"]
    try:
        cookie = result.headers["set-cookie"].lower()
        assert "secure" in cookie
        assert "samesite=none" in cookie
    finally:
        engine = create_engine(settings.database_url)
        with engine.begin() as connection:
            connection.execute(delete(Sheet).where(Sheet.id == sheet_id))
        engine.dispose()


def test_image_upload_is_private_and_persistent(client):
    headers = {"Origin": ORIGIN, "Content-Type": "image/png"}
    result = client.post("/api/sheets", json={"password": "a-strong-test-password"}, headers={"Origin": ORIGIN})
    assert result.status_code == 201
    sheet_id = result.json()["id"]
    path = f"/api/sheets/{sheet_id}/images"
    png = b"\x89PNG\r\n\x1a\nimage-data"
    try:
        upload = client.post(path, content=png, headers=headers)
        assert upload.status_code == 201
        image_id = upload.json()["id"]
        image_path = f"{path}/{image_id}"
        downloaded = client.get(image_path)
        assert downloaded.status_code == 200
        assert downloaded.content == png
        assert downloaded.headers["content-type"] == "image/png"
        assert client.post(path, content=b"<svg/>", headers={**headers, "Content-Type": "image/svg+xml"}).status_code == 415
        assert client.post(path, content=b"x" * (2 * 1024 * 1024 + 1), headers=headers).status_code == 413
        client.cookies.clear()
        assert client.get(image_path).status_code == 401
    finally:
        engine = create_engine(settings.database_url)
        with engine.begin() as connection:
            connection.execute(delete(Sheet).where(Sheet.id == sheet_id))
        engine.dispose()


def test_google_accounts_and_email_invitations(client, monkeypatch):
    from app import main

    owner_claims = {
        "sub": "test-google-owner",
        "email": "owner@example.test",
        "email_verified": True,
        "name": "Sheet Owner",
    }
    invitee_claims = {
        "sub": "test-google-invitee",
        "email": "invitee@example.test",
        "email_verified": True,
        "name": "Sheet Invitee",
    }
    monkeypatch.setattr(main, "verify_google_credential", lambda credential: owner_claims if credential == "o" * 30 else invitee_claims)
    sent = []
    monkeypatch.setattr(main, "send_invitation", lambda email, inviter, url, title: sent.append((email, inviter, url, title)))
    headers = {"Origin": ORIGIN}
    client.cookies.clear()
    user_ids = []
    sheet_id = None
    try:
        owner = client.post("/api/auth/google", json={"credential": "o" * 30}, headers=headers)
        assert owner.status_code == 200
        owner_id = owner.json()["id"]
        user_ids.append(owner_id)
        assert client.get("/api/auth/me").json()["user"]["email"] == "owner@example.test"

        created = client.post("/api/sheets", json={"password": "a-strong-test-password"}, headers=headers)
        assert created.status_code == 201
        sheet_id = created.json()["id"]
        dashboard = client.get("/api/sheets/mine")
        assert dashboard.status_code == 200
        assert dashboard.json()["sheets"][0]["role"] == "owner"

        invited = client.post(
            f"/api/sheets/{sheet_id}/invitations",
            json={"email": "invitee@example.test"},
            headers=headers,
        )
        assert invited.status_code == 201
        assert sent[0][0] == "invitee@example.test"
        invite_token = sent[0][2].rsplit("/", 1)[-1]
        assert client.post(f"/api/invitations/{invite_token}/accept", headers=headers).status_code == 403

        client.cookies.clear()
        invitee = client.post("/api/auth/google", json={"credential": "i" * 30}, headers=headers)
        assert invitee.status_code == 200
        user_ids.append(invitee.json()["id"])
        accepted = client.post(f"/api/invitations/{invite_token}/accept", headers=headers)
        assert accepted.status_code == 200
        assert accepted.json()["path"] == f"/sheet/{sheet_id}"
        reopened = client.post(f"/api/invitations/{invite_token}/accept", headers=headers)
        assert reopened.status_code == 200
        assert reopened.json()["path"] == f"/sheet/{sheet_id}"
        assert client.get("/api/sheets/mine").json()["sheets"][0]["id"] == sheet_id
        assert client.get(f"/api/sheets/{sheet_id}/session").status_code == 200
    finally:
        client.cookies.clear()
        engine = create_engine(settings.database_url)
        with engine.begin() as connection:
            if sheet_id:
                connection.execute(delete(Sheet).where(Sheet.id == sheet_id))
            if user_ids:
                connection.execute(delete(User).where(User.id.in_(user_ids)))
        engine.dispose()


def test_password_join_creates_persistent_membership(client, monkeypatch):
    from app import main

    claims = {
        "sub": "test-google-password-join",
        "email": "joiner@example.test",
        "email_verified": True,
        "name": "Password Joiner",
    }
    monkeypatch.setattr(main, "verify_google_credential", lambda credential: claims)
    headers = {"Origin": ORIGIN}
    client.cookies.clear()
    sheet_id = None
    user_id = None
    try:
        created = client.post("/api/sheets", json={"password": "a-strong-test-password"}, headers=headers)
        assert created.status_code == 201
        sheet_id = created.json()["id"]

        client.cookies.clear()
        account = client.post("/api/auth/google", json={"credential": "j" * 30}, headers=headers)
        assert account.status_code == 200
        user_id = account.json()["id"]
        assert client.post(f"/api/sheets/{sheet_id}/access", json={"password": "a-strong-test-password"}, headers=headers).status_code == 200
        assert client.post(f"/api/sheets/{sheet_id}/join", headers=headers).status_code == 200

        client.cookies.clear()
        assert client.post("/api/auth/google", json={"credential": "j" * 30}, headers=headers).status_code == 200
        assert client.get(f"/api/sheets/{sheet_id}/session").status_code == 200
        assert client.get("/api/sheets/mine").json()["sheets"][0]["role"] == "owner"
    finally:
        client.cookies.clear()
        engine = create_engine(settings.database_url)
        with engine.begin() as connection:
            if sheet_id:
                connection.execute(delete(Sheet).where(Sheet.id == sheet_id))
            if user_id:
                connection.execute(delete(User).where(User.id == user_id))
        engine.dispose()


def test_google_sign_in_requires_client_configuration(client, monkeypatch):
    monkeypatch.setattr(settings, "google_client_id", None)
    client.cookies.clear()
    response = client.post(
        "/api/auth/google",
        json={"credential": "unconfigured-google-credential"},
        headers={"Origin": ORIGIN},
    )
    assert response.status_code == 503
    assert response.json()["detail"] == "Google sign-in is not configured"
