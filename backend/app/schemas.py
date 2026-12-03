from typing import Literal
from pydantic import BaseModel, ConfigDict, Field


class PasswordInput(BaseModel):
    password: str = Field(min_length=8, max_length=128)
    model_config = ConfigDict(extra="forbid")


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
