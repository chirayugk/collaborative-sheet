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
