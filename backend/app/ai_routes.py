"""HTTP routes for AI features and "while you were away" recaps."""
import base64
import binascii
import json
import logging
from datetime import datetime, timezone
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert

from . import ai_service as ai
from .board import compare, digest
from .config import settings
from .database import Session
from .github_repo import RepoError, find_link, read_repository
from .models import AiUsage, SheetVisit, User
from .security import limiter, require_origin

log = logging.getLogger(__name__)
MAX_NOTES = 150
MAX_BOARD_TEXT = 60000
MAX_PICTURE = 1_400_000


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Turn(Input):
    role: Literal["user", "assistant"]
    content: str = Field(min_length=1, max_length=4000)


class DesignInput(Input):
    prompt: str = Field(min_length=1, max_length=2000)
    history: list[Turn] = Field(default_factory=list, max_length=12)
    current_design: ai.Design | None = None
    repository: str | None = Field(default=None, max_length=300)  # GitHub link behind current_design


class TextInput(Input):
    action: Literal["rewrite", "shorten", "grammar", "expand", "translate"]
    text: str = Field(min_length=1, max_length=8000)
    language: Literal["English", "Hindi", "Spanish", "French", "German", "Portuguese", "Arabic", "Chinese", "Japanese"] = "English"


class SummaryInput(Input):
    picture: str | None = Field(default=None, max_length=MAX_PICTURE)  # base64 JPEG


class TidyInput(Input):
    note_ids: list[str] = Field(min_length=3, max_length=MAX_NOTES)
    headings: list[str] = Field(default_factory=list, max_length=20)


class ChangeItem(Input):
    change: Literal["added", "edited", "moved", "removed"]
    kind: str = Field(max_length=20)
    before: str = Field(max_length=200)
    after: str = Field(max_length=200)


class RecapInput(Input):
    editors: list[str] = Field(max_length=20)
    counts: dict[Literal["added", "edited", "moved", "removed"], int]
    items: list[ChangeItem] = Field(max_length=40)


async def used_today(user_id: str) -> int:
    async with Session() as db:
        row = await db.get(AiUsage, {"day": datetime.now(timezone.utc).date(), "scope": user_id})
        return row.requests if row else 0


async def spend(user_id: str):
    """Count one AI request, refusing it (and not counting it) once a daily limit is reached."""
    if not ai.enabled():
        raise HTTPException(503, "AI features are not configured on this server")
    if not limiter.allow(f"ai:{user_id}", 12):
        raise HTTPException(429, "Too many AI requests; wait one minute")
    today = datetime.now(timezone.utc).date()
    limits = (
        (user_id, settings.ai_daily_limit_per_user, "You have used today's AI requests. They reset at midnight UTC."),
        ("all", settings.ai_daily_limit_total, "This site has used today's AI requests. They reset at midnight UTC."),
    )
    async with Session.begin() as db:
        for scope, limit, message in limits:
            statement = insert(AiUsage).values(day=today, scope=scope, requests=1)
            statement = statement.on_conflict_do_update(
                index_elements=[AiUsage.day, AiUsage.scope], set_={"requests": AiUsage.requests + 1}
            ).returning(AiUsage.requests)
            if await db.scalar(statement) > limit:
                raise HTTPException(429, message)  # rolls the counters back


async def run(call):
    try:
        return await call
    except ai.AiError as exc:
        raise HTTPException(502, str(exc)) from exc


def valid_picture(value: str | None) -> str | None:
    if not value:
        return None
    try:
        data = base64.b64decode(value, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise HTTPException(422, "The board picture is invalid") from exc
    if not data.startswith(b"\xff\xd8\xff"):
        raise HTTPException(422, "The board picture must be a JPEG")
    return value


def create_ai_router(hub, valid_id, require_sheet_access) -> APIRouter:
    router = APIRouter(prefix="/api/sheets/{sheet_id}/ai")

    async def member(sheet_id: str, request: Request) -> User:
        valid_id(sheet_id)
        if request.method == "POST":
            require_origin(request)
        return await require_sheet_access(request, sheet_id)

    @router.get("/status")
    async def status(sheet_id: str, request: Request):
        user = await member(sheet_id, request)
        used = await used_today(user.id) if ai.enabled() else 0
        return {"enabled": ai.enabled(), "remaining": max(0, settings.ai_daily_limit_per_user - used)}

    @router.post("/design")
    async def design(sheet_id: str, payload: DesignInput, request: Request):
        user = await member(sheet_id, request)
        link = find_link(payload.prompt) or find_link(payload.repository or "")
        repository = None
        if link and ai.enabled():
            if not limiter.allow(f"github:{user.id}", 12):
                raise HTTPException(429, "Too many AI requests; wait one minute")
            try:
                repository = await read_repository(link)  # before spend: a wrong link costs nothing
            except RepoError as exc:
                raise HTTPException(400, str(exc)) from exc
        await spend(user.id)
        messages = [turn.model_dump() for turn in payload.history]
        prompt = payload.prompt
        if payload.current_design:
            current = ai.clean_design(payload.current_design, bool(repository)).model_dump(exclude={"reply"})
            prompt += f"\n\ncurrent_design (data):\n{ai.as_data(current)}"
        instructions = ai.DESIGN_PROMPT
        if repository:
            instructions += ai.REPOSITORY_PROMPT
            prompt += f"\n\nrepository (data):\n{ai.as_data(repository)}"
        messages.append({"role": "user", "content": prompt})
        result = await run(ai.structured(ai.Design, settings.openai_model, instructions, messages, 16000 if repository else 10000))
        return ai.clean_design(result, bool(repository))

    @router.post("/text")
    async def text(sheet_id: str, payload: TextInput, request: Request):
        user = await member(sheet_id, request)
        await spend(user.id)

        async def lines():
            try:
                async for delta in ai.stream_text(payload.action, payload.text, payload.language):
                    yield json.dumps({"delta": delta}) + "\n"
                yield json.dumps({"done": True}) + "\n"
            except ai.AiError as exc:
                yield json.dumps({"error": str(exc)}) + "\n"
            except Exception:
                log.exception("Text helper failed")
                yield json.dumps({"error": "The text helper failed. Try again."}) + "\n"

        return StreamingResponse(lines(), media_type="application/x-ndjson", headers={"X-Accel-Buffering": "no"})

    @router.post("/summary")
    async def summary(sheet_id: str, payload: SummaryInput, request: Request):
        user = await member(sheet_id, request)
        picture = valid_picture(payload.picture)
        elements = await hub.current_elements(sheet_id)
        if not elements:
            raise HTTPException(400, "This board is empty. Add something to it first.")
        await spend(user.id)
        texts, size, omitted = [], 0, 0
        for item in sorted(elements.values(), key=lambda value: (value["frame"][1], value["frame"][0])):
            value = item["text"].strip()
            if not value:
                continue
            if size + len(value) > MAX_BOARD_TEXT:
                omitted += 1
                continue
            size += len(value)
            texts.append({"text": value, "x": item["frame"][0], "y": item["frame"][1]})
        kinds: dict[str, int] = {}
        for item in elements.values():
            kinds[item["kind"]] = kinds.get(item["kind"], 0) + 1
        content = [{"type": "input_text", "text": "Board (data):\n" + ai.as_data({"element_counts": kinds, "texts": texts, "texts_left_out": omitted})}]
        if picture:
            content.append({"type": "input_image", "image_url": f"data:image/jpeg;base64,{picture}", "detail": "auto"})
        return await run(ai.structured(ai.Summary, settings.openai_model, ai.SUMMARY_PROMPT, [{"role": "user", "content": content}]))

    @router.post("/tidy")
    async def tidy(sheet_id: str, payload: TidyInput, request: Request):
        user = await member(sheet_id, request)
        elements = await hub.current_elements(sheet_id)
        # Short IDs are cheaper and harder for the model to mangle than the real ones.
        notes = {
            f"n{index}": note_id
            for index, note_id in enumerate(dict.fromkeys(payload.note_ids))
            if note_id in elements and elements[note_id]["kind"] == "text" and elements[note_id]["text"].strip()
        }
        if len(notes) < 3:
            raise HTTPException(400, "Add at least three text notes before tidying up")
        await spend(user.id)
        data = {
            "notes": [{"id": key, "text": elements[note_id]["text"][:400]} for key, note_id in notes.items()],
            "existing_headings": [heading[:100] for heading in payload.headings],
        }
        result = await run(ai.structured(ai.Grouping, settings.openai_model, ai.TIDY_PROMPT, "Notes (data):\n" + ai.as_data(data)))
        groups = ai.clean_groups(result, list(notes))
        return {"groups": [{"heading": group["heading"], "ids": [notes[key] for key in group["ids"]]} for group in groups]}

    @router.get("/away")
    async def away(sheet_id: str, request: Request):
        """What others changed since this person last left. Works without OpenAI."""
        user = await member(sheet_id, request)
        async with Session() as db:
            visit = await db.get(SheetVisit, {"sheet_id": sheet_id, "user_id": user.id})
            if visit is None or visit.seen is None or visit.seen_at is None:
                return {"changes": None}
            rows = (await db.execute(
                select(User.id, User.name, SheetVisit.edited_at)
                .outerjoin(SheetVisit, (SheetVisit.user_id == User.id) & (SheetVisit.sheet_id == sheet_id))
                .where(User.id.in_(select(SheetVisit.user_id).where(SheetVisit.sheet_id == sheet_id)) | User.id.in_(list(hub.editors(sheet_id))))
            )).all()
        live = hub.editors(sheet_id)
        editors = sorted(
            name for user_id, name, edited_at in rows
            if user_id != user.id and any(moment and moment > visit.seen_at for moment in (edited_at, live.get(user_id)))
        )
        if not editors:
            return {"changes": None}  # anything new came from this person's other device or offline edits
        changes = compare(visit.seen, digest(await hub.current_elements(sheet_id)))
        if not changes["items"]:
            return {"changes": None}
        return {"changes": {"since": visit.seen_at.isoformat(), "editors": editors[:20], **changes}}

    @router.post("/recap")
    async def recap(sheet_id: str, payload: RecapInput, request: Request):
        user = await member(sheet_id, request)
        await spend(user.id)
        return await run(ai.structured(ai.Recap, settings.openai_fast_model, ai.RECAP_PROMPT, "Changes (data):\n" + ai.as_data(payload.model_dump()), 2000))

    return router
