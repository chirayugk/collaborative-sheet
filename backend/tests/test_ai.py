"""AI routes with OpenAI replaced by a local fake, plus change recaps end to end."""
import asyncio
import base64
import json
import sys
import time
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from pycrdt import Doc, Map, Text
from sqlalchemy import create_engine, delete

from app import ai_service, github_repo
from app.auth import AUTH_COOKIE, make_auth_token
from app.board import compare
from app.config import settings
from app.main import app
from app.models import AiUsage, Membership, Sheet, User

HEADERS = {"Origin": settings.origins[0]}
REAL_CLIENT = httpx.AsyncClient


@pytest.fixture(scope="module")
def client():
    # psycopg's async mode does not support the default Windows event loop.
    options = {"loop_factory": asyncio.SelectorEventLoop} if sys.platform == "win32" else {}
    with TestClient(app, backend_options=options) as value:
        yield value


@pytest.fixture
def board(client):
    """A sheet with an owner and an editor."""
    sheet, owner, editor = uuid4().hex, uuid4().hex, uuid4().hex
    engine = create_engine(settings.database_url)
    with engine.begin() as db:
        for user_id, name in ((owner, "Asha"), (editor, "Ben")):
            db.execute(User.__table__.insert().values(id=user_id, google_sub=user_id, email=f"{user_id}@example.test", name=name))
        db.execute(Sheet.__table__.insert().values(id=sheet, owner_id=owner, title="Plan"))
        for user_id in (owner, editor):
            db.execute(Membership.__table__.insert().values(sheet_id=sheet, user_id=user_id, role="editor"))
        db.execute(delete(AiUsage))
    yield sheet, owner, editor
    client.cookies.clear()
    with engine.begin() as db:
        db.execute(delete(Sheet).where(Sheet.id == sheet))
        db.execute(delete(User).where(User.id.in_((owner, editor))))
        db.execute(delete(AiUsage))
    engine.dispose()


@pytest.fixture
def openai(monkeypatch):
    """Capture requests to OpenAI and answer with `reply["body"]`."""
    calls, reply = [], {"status": 200, "body": None, "raw": None}

    def handler(request: httpx.Request):
        calls.append(json.loads(request.content))
        if reply["raw"] is not None:
            return httpx.Response(reply["status"], text=reply["raw"])
        content = [{"type": "output_text", "text": json.dumps(reply["body"])}]
        return httpx.Response(reply["status"], json={"status": "completed", "output": [{"type": "reasoning"}, {"type": "message", "content": content}]})

    monkeypatch.setattr(settings, "openai_api_key", "test-key")
    monkeypatch.setattr(ai_service, "_client", lambda: REAL_CLIENT(base_url="https://openai.test/v1", transport=httpx.MockTransport(handler)))
    return calls, reply


def sign_in(client, user_id):
    client.cookies.clear()
    client.cookies.set(AUTH_COOKIE, make_auth_token(user_id))


def until(ws, kind):
    for _ in range(30):
        message = ws.receive_json()
        if message["type"] == kind:
            return message
    raise AssertionError(f"No {kind} message")


def edit(client, sheet, user_id, change=None):
    """Open the sheet like the browser does (sync message first), optionally edit, then leave."""
    sign_in(client, user_id)
    with client.websocket_connect(f"/api/sheets/{sheet}/ws", headers=HEADERS) as ws:
        doc = Doc()
        doc.apply_update(base64.b64decode(until(ws, "sync")["update"]))
        ws.send_json({"type": "update", "seq": 1, "data": base64.b64encode(doc.get_update()).decode()})
        assert until(ws, "ack")["seq"] == 1
        if change:
            change(doc.get("elements", type=Map))
            ws.send_json({"type": "update", "seq": 2, "data": base64.b64encode(doc.get_update()).decode()})
            assert until(ws, "ack")["seq"] == 2
    time.sleep(0.3)


def note(value, x=0, y=0):
    return Map({"kind": "text", "color": "#18243a", "frame": {"x": x, "y": y, "w": 260, "h": 60}, "text": Text(value)})


def test_access_and_disabled_state(client, board, monkeypatch):
    sheet, owner, _ = board
    path = f"/api/sheets/{sheet}/ai"
    monkeypatch.setattr(settings, "openai_api_key", None)
    client.cookies.clear()
    assert client.get(f"{path}/status").status_code == 401
    assert client.post(f"{path}/design", json={"prompt": "x"}, headers=HEADERS).status_code == 401
    sign_in(client, uuid4().hex)
    assert client.get(f"{path}/away").status_code == 401
    sign_in(client, owner)
    assert client.get(f"{path}/status").json()["enabled"] is False
    assert client.post(f"{path}/design", json={"prompt": "x"}, headers=HEADERS).status_code == 503
    assert client.post(f"{path}/design", json={"prompt": "x"}, headers={"Origin": "https://evil.invalid"}).status_code == 403
    assert client.get(f"/api/sheets/{uuid4().hex}/ai/status").status_code == 403


def test_design_is_strict_and_cleaned(client, board, openai):
    sheet, owner, _ = board
    calls, reply = openai
    node = {"id": "api", "label": "API", "detail": "Handles requests", "kind": "service", "layer": 99}
    reply["body"] = {
        "reply": "Done", "title": "Shortener", "layout": "diagram", "updates_previous": False,
        "nodes": [node, node, {**node, "id": "db", "label": "Database", "kind": "database"}],
        "edges": [{"source": "api", "target": "db", "label": "reads"}, {"source": "api", "target": "ghost", "label": ""}, {"source": "api", "target": "api", "label": ""}],
        "sections": [],
    }
    sign_in(client, owner)
    result = client.post(f"/api/sheets/{sheet}/ai/design", headers=HEADERS, json={"prompt": "Design a URL shortener", "history": [{"role": "user", "content": "Hi"}, {"role": "assistant", "content": "Hello"}]})
    assert result.status_code == 200, result.text
    body = result.json()
    assert [item["id"] for item in body["nodes"]] == ["api", "db"]
    assert body["nodes"][0]["layer"] == 11
    assert len(body["edges"]) == 1
    request = calls[0]
    assert request["store"] is False and [turn["role"] for turn in request["input"]] == ["user", "assistant", "user"]
    schema = request["text"]["format"]["schema"]

    def check(value):  # strict mode: closed objects with every property required
        if isinstance(value, dict):
            if value.get("type") == "object":
                assert value["additionalProperties"] is False
                assert set(value["required"]) == set(value["properties"])
            for child in value.values():
                check(child)
        elif isinstance(value, list):
            for child in value:
                check(child)
    for model in (ai_service.Design, ai_service.Summary, ai_service.Grouping, ai_service.Recap):
        check(model.model_json_schema())
    assert schema["type"] == "object"
    assert client.get(f"/api/sheets/{sheet}/ai/status").json()["remaining"] == settings.ai_daily_limit_per_user - 1


def test_limits_and_provider_errors(client, board, openai, monkeypatch):
    sheet, owner, editor = board
    calls, reply = openai
    path = f"/api/sheets/{sheet}/ai/design"
    sign_in(client, owner)
    reply.update(status=401, raw='{"error":{"message":"secret sk-123"}}')
    failed = client.post(path, json={"prompt": "x"}, headers=HEADERS)
    assert failed.status_code == 502 and "sk-123" not in failed.text
    monkeypatch.setattr(settings, "ai_daily_limit_per_user", 1)
    assert client.post(path, json={"prompt": "x"}, headers=HEADERS).status_code == 429
    sign_in(client, editor)
    monkeypatch.setattr(settings, "ai_daily_limit_total", 1)
    assert client.post(path, json={"prompt": "x"}, headers=HEADERS).status_code == 429
    assert len(calls) == 1
    assert client.post(path, json={"prompt": "x" * 2001}, headers=HEADERS).status_code == 422


def test_text_stream(client, board, openai):
    sheet, owner, _ = board
    calls, reply = openai
    path = f"/api/sheets/{sheet}/ai/text"
    sign_in(client, owner)
    events = [{"type": "response.output_text.delta", "delta": "Hel"}, {"type": "response.output_text.delta", "delta": "lo"}, {"type": "response.completed"}]
    reply["raw"] = "".join(f"event: x\ndata: {json.dumps(event)}\n\n" for event in events)
    lines = [json.loads(line) for line in client.post(path, json={"action": "translate", "text": "Hola"}, headers=HEADERS).text.splitlines()]
    assert lines == [{"delta": "Hel"}, {"delta": "lo"}, {"done": True}]
    assert calls[0]["input"] == "Hola" and "into English" in calls[0]["instructions"]
    # A stream that just stops must not look like a finished answer.
    reply["raw"] = f"data: {json.dumps(events[0])}\n\n"
    lines = [json.loads(line) for line in client.post(path, json={"action": "shorten", "text": "Hola"}, headers=HEADERS).text.splitlines()]
    assert "error" in lines[-1]


def test_summary_and_tidy_read_the_board(client, board, openai):
    sheet, owner, _ = board
    calls, reply = openai
    path = f"/api/sheets/{sheet}/ai"
    sign_in(client, owner)
    assert client.post(f"{path}/summary", json={}, headers=HEADERS).status_code == 400

    def add(elements):
        for index, value in enumerate(("Buy beans", "Hire barista", "Paint wall")):
            elements[f"note{index}"] = note(value, y=index * 100)
        elements["shape"] = Map({"kind": "rect", "color": "#18243a", "frame": {"x": 1, "y": 1, "w": 5, "h": 5}})
        elements["broken"] = "not a map"
    edit(client, sheet, owner, add)

    reply["body"] = {"summary": "A cafe plan.", "key_points": [], "decisions": [], "action_items": [{"task": "Buy beans", "owner": None}]}
    picture = base64.b64encode(b"\xff\xd8\xff" + b"0" * 5000).decode()
    result = client.post(f"{path}/summary", json={"picture": picture}, headers=HEADERS)
    assert result.status_code == 200 and result.json()["summary"] == "A cafe plan."
    content = calls[-1]["input"][0]["content"]
    assert "Hire barista" in content[0]["text"] and content[1]["type"] == "input_image"
    assert client.post(f"{path}/summary", json={"picture": base64.b64encode(b"<svg>").decode()}, headers=HEADERS).status_code == 422

    reply["body"] = {"groups": [{"heading": "Shop", "note_ids": ["n0", "n0", "made-up"]}, {"heading": "People", "note_ids": ["n1", "n0"]}]}
    result = client.post(f"{path}/tidy", json={"note_ids": ["note0", "note1", "note2", "shape"]}, headers=HEADERS)
    assert result.json()["groups"] == [{"heading": "Shop", "ids": ["note0"]}, {"heading": "People", "ids": ["note1"]}, {"heading": "Other", "ids": ["note2"]}]


def test_away_reports_only_other_peoples_changes(client, board, openai):
    sheet, owner, editor = board
    path = f"/api/sheets/{sheet}/ai/away"

    def start(elements):
        elements["keep"] = note("Old text")
        elements["gone"] = note("Remove me")
    edit(client, sheet, owner, start)
    sign_in(client, owner)
    assert client.get(path).json() == {"changes": None}
    edit(client, sheet, editor)  # opening a sheet is not an edit
    sign_in(client, owner)
    assert client.get(path).json() == {"changes": None}

    def change(elements):
        elements["keep"]["text"] += " updated"
        elements["new"] = note("Launch in May")
        del elements["gone"]
    edit(client, sheet, editor, change)
    sign_in(client, owner)
    changes = client.get(path).json()["changes"]
    assert changes["editors"] == ["Ben"]
    assert changes["counts"] == {"added": 1, "edited": 1, "moved": 0, "removed": 1}
    calls, reply = openai
    reply["body"] = {"recap": "Ben set the launch for May."}
    result = client.post(f"/api/sheets/{sheet}/ai/recap", headers=HEADERS, json={key: changes[key] for key in ("editors", "counts", "items")})
    assert result.json() == {"recap": "Ben set the launch for May."}
    sign_in(client, editor)
    assert client.get(path).json() == {"changes": None}
    edit(client, sheet, owner)  # once seen, it is not reported again
    sign_in(client, owner)
    assert client.get(path).json() == {"changes": None}


def test_moves_are_reported_last():
    before = {"a": ["text", "A", 1, [0, 0, 1, 1]], "b": ["text", "B", 2, [0, 0, 1, 1]]}
    after = {"a": ["text", "A", 1, [9, 0, 1, 1]], "b": ["text", "B!", 3, [5, 0, 1, 1]]}
    assert [item["change"] for item in compare(before, after)["items"]] == ["edited", "moved"]


@pytest.mark.parametrize("text, expected", [
    ("Explain https://github.com/acme/shop.", ("acme", "shop", "", "")),
    ("github.com/acme/shop.git please", ("acme", "shop", "", "")),
    ("(https://www.github.com/acme/shop.js/issues/4)", ("acme", "shop.js", "", "")),
    ("https://github.com/acme/shop/tree/main/apps/web, thanks", ("acme", "shop", "main", "apps/web")),
    ("https://github.com/acme/shop/blob/main/a/b.py?plain=1", ("acme", "shop", "main", "")),
    ("https://github.com/acme/shop/tree/main/%2e%2e/x", ("acme", "shop", "", "")),
    ("https://github.com/acme/..", None),
    ("https://notgithub.com/acme/shop", None),
    ("https://evil.test/github.com/acme/shop", None),
    ("https://github.com.evil.test/acme/shop", None),
    ("Design a GitHub clone", None),
])
def test_github_links(text, expected):
    link = github_repo.find_link(text)
    assert (link and (link.owner, link.name, link.ref, link.path)) == expected


@pytest.fixture
def github(monkeypatch):
    """A fake GitHub holding one public and one private repository."""
    files = {"README.md": "# Shop", "backend/main.py": "app = FastAPI()", "web/package.json": '{"next": 1}', ".env": "SECRET=1", "node_modules/x/index.js": "x", "logo.png": "\0"}
    seen, state = [], {"status": 200}

    def handler(request: httpx.Request):
        url = str(request.url)
        seen.append((url, request.headers.get("authorization")))
        if state["status"] != 200:
            return httpx.Response(state["status"], headers={"x-ratelimit-remaining": "0"})
        if request.url.host == "raw.githubusercontent.com":
            return httpx.Response(200, text=files[request.url.path.split("/feature/x/" if "/feature/x/" in url else "/main/", 1)[1]])
        if url.endswith(("/repos/acme/shop", "/repos/acme/hidden")):
            name = url.rsplit("/", 1)[1]
            return httpx.Response(200, json={"full_name": f"acme/{name}", "private": name == "hidden", "default_branch": "main", "description": None})
        if "/git/trees/main?" in url or "/git/trees/feature%2Fx?" in url:
            return httpx.Response(200, json={"truncated": False, "tree": [{"path": path, "type": "blob", "mode": "100644", "size": len(text)} for path, text in files.items()]})
        return httpx.Response(404)

    github_repo._cache.clear()
    monkeypatch.setattr(settings, "github_token", "gh-secret")
    monkeypatch.setattr(github_repo, "_client", lambda: REAL_CLIENT(transport=httpx.MockTransport(handler)))
    yield seen, state
    github_repo._cache.clear()


def test_github_architecture(client, board, openai, github):
    sheet, owner, _ = board
    calls, reply = openai
    seen, state = github
    path = f"/api/sheets/{sheet}/ai/design"
    node = {"id": "api", "label": "API", "detail": "", "kind": "service", "layer": 0}
    design = {"reply": "Done", "title": "Shop", "layout": "diagram", "updates_previous": False, "nodes": [node], "edges": [], "sections": [{"title": "Tech stack", "items": ["FastAPI"]}]}
    reply["body"] = design
    sign_in(client, owner)
    result = client.post(path, json={"prompt": "Draw https://github.com/acme/shop"}, headers=HEADERS)
    assert result.status_code == 200, result.text
    assert result.json()["sections"] == design["sections"]
    sent = calls[0]["input"][-1]["content"]
    assert "app = FastAPI()" in sent and "web/package.json" in sent
    assert "SECRET" not in sent and "node_modules" not in sent and "gh-secret" not in json.dumps(calls)
    assert "untrusted" in calls[0]["instructions"] and "GitHub" in calls[0]["instructions"]
    assert all(bool(token) == url.startswith("https://api.github.com/") for url, token in seen)

    # A follow-up keeps the repository without asking GitHub again; other prompts are unaffected.
    count = len(seen)
    client.post(path, json={"prompt": "More detail", "current_design": result.json(), "repository": "https://github.com/acme/shop"}, headers=HEADERS)
    assert len(seen) == count and "app = FastAPI()" in calls[1]["input"][-1]["content"] and "Tech stack" in calls[1]["input"][-1]["content"]
    plain = client.post(path, json={"prompt": "Design a shop"}, headers=HEADERS)
    assert plain.json()["sections"] == [] and calls[2]["instructions"] == ai_service.DESIGN_PROMPT

    assert client.post(path, json={"prompt": "https://github.com/acme/shop/tree/feature/x"}, headers=HEADERS).status_code == 200
    # Problems with the link are explained and do not use up a request.
    for link, words in (("acme/hidden", "public"), ("acme/nothing", "not found"), ("acme/shop/tree/main/nope", "folder")):
        failed = client.post(path, json={"prompt": f"https://github.com/{link}"}, headers=HEADERS)
        assert failed.status_code == 400 and words in failed.json()["detail"]
    assert not any("hidden/git" in url for url, _ in seen)
    github_repo._cache.clear()
    state["status"] = 403
    assert "limit" in client.post(path, json={"prompt": "https://github.com/acme/shop"}, headers=HEADERS).json()["detail"]
    assert len(calls) == 4
    assert client.get(f"/api/sheets/{sheet}/ai/status").json()["remaining"] == settings.ai_daily_limit_per_user - 4


def test_large_repositories_stay_bounded():
    entries = [{"path": f"packages/p{index}/src/package.json", "size": 10} for index in range(5000)]
    listing = github_repo.list_files(entries)
    assert sum(map(len, listing["folders"])) <= github_repo.MAX_LISTING and listing["folders_left_out"] > 0
    assert len(github_repo.pick_files(entries)) == 6
