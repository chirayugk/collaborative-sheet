from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    database_url: str
    secret_key: str = Field(min_length=32)
    allowed_origins: str = (
        "https://collaborative-sheet-git-main-chirayu-s-gk.vercel.app,"
        "https://collaborative-sheet-74ekk9loh-chirayu-s-gk.vercel.app,"
        "https://collaborative-sheet-nct9ksoce-chirayu-s-gk.vercel.app,"
        "https://collaborative-sheet-i0cpt22p2-chirayu-s-gk.vercel.app"
    )
    cookie_secure: bool = False
    access_ttl_seconds: int = Field(default=28800, ge=300, le=86400)
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    @field_validator("database_url", mode="before")
    @classmethod
    def normalize_database_url(cls, value: str) -> str:
        if value.startswith("postgres://"):
            return "postgresql+psycopg://" + value[len("postgres://"):]
        if value.startswith("postgresql://"):
            return "postgresql+psycopg://" + value[len("postgresql://"):]
        return value

    @property
    def origins(self) -> list[str]:
        return [value.strip().rstrip("/") for value in self.allowed_origins.split(",") if value.strip()]


settings = Settings()
