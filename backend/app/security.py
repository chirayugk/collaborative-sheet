import time
from collections import OrderedDict, deque
from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerificationError
from fastapi import HTTPException, Request
from itsdangerous import BadSignature, SignatureExpired, URLSafeTimedSerializer
from .config import settings

hasher = PasswordHasher(time_cost=3, memory_cost=65536, parallelism=2)
signer = URLSafeTimedSerializer(settings.secret_key, salt="sheet-access-v1")


class Limiter:
    """Single-process fixed rolling-window limiter. No unbounded key growth."""
    def __init__(self):
        self.buckets: OrderedDict[str, deque[float]] = OrderedDict()

    def allow(self, key: str, limit: int, seconds: int = 60) -> bool:
        now = time.monotonic()
        bucket = self.buckets.setdefault(key, deque())
        self.buckets.move_to_end(key)
        while bucket and bucket[0] <= now - seconds:
            bucket.popleft()
        if len(self.buckets) > 10000:
            self.buckets.popitem(last=False)
        if len(bucket) >= limit:
            return False
        bucket.append(now)
        return True


limiter = Limiter()


def cookie_name(sheet_id: str) -> str:
    return f"sheet_{sheet_id}"


def token(sheet_id: str) -> str:
    return signer.dumps({"sheet": sheet_id})


def authorized(value: str | None, sheet_id: str) -> bool:
    if not value:
        return False
    try:
        data = signer.loads(value, max_age=settings.access_ttl_seconds)
        return isinstance(data, dict) and data.get("sheet") == sheet_id
    except (BadSignature, SignatureExpired):
        return False


def check_password(encoded: str, password: str) -> bool:
    try:
        return hasher.verify(encoded, password)
    except (VerificationError, InvalidHashError):
        return False


def require_access(request: Request, sheet_id: str):
    if not authorized(request.cookies.get(cookie_name(sheet_id)), sheet_id):
        raise HTTPException(401, "Unlock this sheet first")


def require_origin(request: Request):
    if not settings.origin_allowed(request.headers.get("origin")):
        raise HTTPException(403, "Origin not allowed")


def throttle(request: Request, category: str, limit: int):
    ip = request.client.host if request.client else "unknown"
    if not limiter.allow(f"{category}:{ip}", limit):
        raise HTTPException(429, "Too many attempts; wait one minute")
