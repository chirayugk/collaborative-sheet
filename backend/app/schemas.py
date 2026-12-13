from typing import Literal
from pydantic import BaseModel, ConfigDict, Field, field_validator
import re


class PasswordInput(BaseModel):
    password: str = Field(min_length=8, max_length=128)
    model_config = ConfigDict(extra="forbid")


class CreateSheetInput(BaseModel):
    title: str = Field(default="Untitled sheet", min_length=1, max_length=200)
    model_config = ConfigDict(extra="forbid")


class PatchSheetInput(BaseModel):
    title: str = Field(min_length=1, max_length=200)
    model_config = ConfigDict(extra="forbid")


class GoogleCredential(BaseModel):
    credential: str = Field(min_length=20, max_length=8192)
    model_config = ConfigDict(extra="forbid")


class InvitationInput(BaseModel):
    email: str = Field(min_length=3, max_length=320)
    model_config = ConfigDict(extra="forbid")

    @field_validator("email")
    @classmethod
    def valid_email(cls, value: str) -> str:
        value = value.strip().lower()
        if not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", value):
            raise ValueError("Enter a valid email address")
        return value


class ClientUpdate(BaseModel):
    type: Literal["update"]
    seq: int = Field(ge=1, le=9007199254740991)
    data: str = Field(max_length=2800000)
    model_config = ConfigDict(extra="forbid")


class ClientActivity(BaseModel):
    type: Literal["activity"]
    x: float = Field(ge=0, le=1600)
    y: float = Field(ge=0, le=1000)
    selected: str | None = Field(default=None, max_length=100)
    label: Literal["Text box", "Image", "Shape", "Drawing", "Canvas"]
    action: Literal["viewing", "editing", "moving"]
    model_config = ConfigDict(extra="forbid")
