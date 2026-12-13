from itsdangerous import BadSignature, SignatureExpired, URLSafeTimedSerializer
from .config import settings

AUTH_COOKIE = "collaborative_sheet_session"
auth_signer = URLSafeTimedSerializer(settings.secret_key, salt="user-session-v1")


def make_auth_token(user_id: str) -> str:
    return auth_signer.dumps({"user": user_id})


def auth_user_id(value: str | None) -> str | None:
    if not value:
        return None
    try:
        data = auth_signer.loads(value, max_age=settings.auth_ttl_seconds)
    except (BadSignature, SignatureExpired):
        return None
    user_id = data.get("user") if isinstance(data, dict) else None
    return user_id if isinstance(user_id, str) else None


# Short-lived, sheet-scoped ticket for opening the WebSocket directly against the backend.
# Needed when the frontend proxies HTTP through its own domain (Vercel rewrites), because the
# auth cookie then belongs to the frontend domain and rewrites cannot carry WebSockets.
ws_ticket_signer = URLSafeTimedSerializer(settings.secret_key, salt="ws-ticket-v1")
WS_TICKET_TTL_SECONDS = 120


def make_ws_ticket(user_id: str, sheet_id: str) -> str:
    return ws_ticket_signer.dumps({"user": user_id, "sheet": sheet_id})


def ws_ticket_user_id(value: str | None, sheet_id: str) -> str | None:
    if not value:
        return None
    try:
        data = ws_ticket_signer.loads(value, max_age=WS_TICKET_TTL_SECONDS)
    except (BadSignature, SignatureExpired):
        return None
    if not isinstance(data, dict) or data.get("sheet") != sheet_id or not isinstance(data.get("user"), str):
        return None
    return data["user"]
