from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    database_url: str
    secret_key: str = Field(min_length=32)
    allowed_origins: str = "http://localhost:3000"
    cookie_secure: bool = False
    access_ttl_seconds: int = Field(default=28800, ge=300, le=86400)
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    @property
    def origins(self) -> list[str]:
        return [value.strip().rstrip("/") for value in self.allowed_origins.split(",") if value.strip()]


settings = Settings()
