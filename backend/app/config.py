from urllib.parse import urlsplit

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    database_url: str
    secret_key: str = Field(min_length=32)
    allowed_origins: str = (
        "https://collaborative-sheet-five.vercel.app,"
        "https://collaborative-sheet-bguiydbwb-chirayu-s-gk.vercel.app"
    )

    cookie_secure: bool = False
    access_ttl_seconds: int = Field(default=28800, ge=300, le=86400)
    auth_ttl_seconds: int = Field(default=2592000, ge=300, le=2592000)
    google_client_id: str | None = None
    frontend_url: str = "http://localhost:3000"
    smtp_host: str | None = None
    smtp_port: int = Field(default=587, ge=1, le=65535)
    smtp_username: str | None = None
    smtp_password: str | None = None
    smtp_from: str | None = None
    resend_api_key: str | None = None
    brevo_api_key: str | None = None
    # AI features stay hidden until OPENAI_API_KEY is set.
    openai_api_key: str | None = None
    openai_base_url: str = "https://api.openai.com/v1"
    openai_model: str = "gpt-6.1-terra"  # diagrams, summaries, tidy up
    openai_fast_model: str = "gpt-6-luna"  # text helper and change recaps
    openai_reasoning_effort: str = "low"  # leave empty for models without reasoning
    github_token: str | None = None  # optional; raises GitHub's limit from 60 to 5,000 requests an hour
    ai_daily_limit_per_user: int = Field(default=50, ge=0)
    ai_daily_limit_total: int = Field(default=500, ge=0)
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    @field_validator("brevo_api_key", "resend_api_key", "smtp_from", "frontend_url", "openai_api_key", "openai_base_url", "openai_model", "openai_fast_model", "openai_reasoning_effort", "github_token", mode="before")
    @classmethod
    def clean_pasted_value(cls, value):
        # Values pasted into a hosting dashboard often carry stray spaces, newlines or quotes.
        if not isinstance(value, str):
            return value
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1].strip()
        return value

    @field_validator("database_url", mode="before")
    @classmethod
    def normalize_database_url(cls, value: str) -> str:
        if value.startswith("postgres://"):
            return "postgresql+psycopg://" + value[len("postgres://"):]
        if value.startswith("postgresql://"):
            return "postgresql+psycopg://" + value[len("postgresql://"):]
        return value

    @property
    def email_from(self) -> str:
        return self.smtp_from or "Collaborative Sheet <onboarding@resend.dev>"

    @property
    def origins(self) -> list[str]:
        return [value.strip().rstrip("/") for value in self.allowed_origins.split(",") if value.strip()]

    def public_url(self, origin: str | None) -> str:
        """Base URL for emailed links. An unset (localhost) FRONTEND_URL falls back to the
        allowed origin the request came from, so deployments never email localhost links."""
        configured = self.frontend_url.strip().rstrip("/")
        is_local = not configured or urlsplit(configured).hostname in ("localhost", "127.0.0.1")
        if is_local and origin and self.origin_allowed(origin):
            return origin.rstrip("/")
        return configured

    def origin_allowed(self, origin: str | None) -> bool:
        if not origin:
            return False
        origin = origin.rstrip("/")
        if origin in self.origins:
            return True
        return origin.startswith("https://collaborative-sheet") and origin.endswith(".vercel.app")


settings = Settings()
