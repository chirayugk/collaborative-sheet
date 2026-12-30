"""Reads a public GitHub repository so the assistant can draw its architecture.

Only api.github.com and raw.githubusercontent.com are contacted, nothing is cloned or run,
and private repositories are refused even if the server's token could open them.
"""
import asyncio
import logging
import re
import time
from collections import Counter, OrderedDict
from dataclasses import dataclass
from pathlib import PurePosixPath
from urllib.parse import quote, unquote

import httpx

from .config import settings

log = logging.getLogger(__name__)
API, RAW = "https://api.github.com", "https://raw.githubusercontent.com"
TIME_LIMIT = 20
CACHE_SECONDS, CACHE_SIZE = 600, 8
MAX_LISTING, MAX_CONTENT, MAX_FILE, MAX_FILES, MAX_BLOB = 14000, 60000, 6000, 28, 300_000

LINK = re.compile(
    r"(?<![\w.@/-])(?:https?://)?(?:www\.)?github\.com/([A-Za-z0-9][A-Za-z0-9-]{0,38})/([A-Za-z0-9._-]{1,100})(/[^\s?#\"'<>()\[\]]*)?",
    re.IGNORECASE,
)
SKIPPED_FOLDERS = {
    "node_modules", "vendor", "vendors", "third_party", "dist", "build", "out", "target", "coverage", "__pycache__", "venv",
    ".venv", ".git", ".idea", ".vscode", ".yarn", "__snapshots__", "fixtures", "testdata",
}
QUIET_FOLDERS = {"test", "tests", "__tests__", "spec", "e2e", "example", "examples", "docs", "doc", "samples", "benchmarks", "bench", "scripts", "locales", "i18n", ".github"}
CODE = {
    ".py", ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".go", ".rs", ".java", ".kt", ".rb", ".php", ".cs", ".swift", ".dart",
    ".scala", ".ex", ".exs", ".c", ".cc", ".cpp", ".vue", ".svelte",
}
# Kinds of files that explain a system, most useful first, with how many of each to read.
KINDS = (
    ("readme", 3, re.compile(r"readme(\.(md|rst|txt|adoc))?$")),
    ("architecture", 3, re.compile(r"(.*(architecture|system[-_]?design|overview).*|claude|agents)\.(md|rst|adoc)$")),
    ("services", 4, re.compile(r"((docker-)?compose[\w.-]*\.ya?ml|serverless\.ya?ml|render\.yaml|vercel\.json|fly\.toml|netlify\.toml|wrangler\.toml|procfile|app\.ya?ml|main\.tf)$")),
    ("dependencies", 6, re.compile(r"(package\.json|requirements[\w-]*\.txt|pyproject\.toml|go\.mod|cargo\.toml|pom\.xml|build\.gradle(\.kts)?|gemfile|composer\.json|pubspec\.yaml|mix\.exs|.*\.csproj)$")),
    ("data", 4, re.compile(r"(schema\.(prisma|sql|graphql|rb|ts)|models?\.(py|ts|js|go|rb)|entities\.\w+|database\.\w+|db\.\w+)$")),
    ("entry", 6, re.compile(r"(main|app|index|server|program|application|manage|cli|lib|mod)\.\w+$")),
    ("routes", 5, re.compile(r"(routes?|router|urls|api|views|controllers?|handlers?|middleware|config|settings)\.\w+$")),
    ("container", 2, re.compile(r"dockerfile$")),
)


class RepoError(Exception):
    """Carries a message that is safe to show to a person."""


@dataclass(frozen=True)
class RepoLink:
    owner: str
    name: str
    ref: str = ""
    path: str = ""


_cache: OrderedDict[RepoLink, tuple[float, dict]] = OrderedDict()


def find_link(text: str) -> RepoLink | None:
    """The first GitHub repository mentioned in a prompt, if any."""
    for match in LINK.finditer(text):
        name = match[2]
        if not match[3]:
            name = name.rstrip(".")  # the end of a sentence
        name = name[:-4] if name.lower().endswith(".git") else name
        if name.strip(".") == "":
            continue
        parts = [part for part in unquote(match[3] or "").rstrip(".,;:!").split("/") if part]
        if ".." in parts or len(parts) < 2 or parts[0] not in ("tree", "blob"):
            return RepoLink(match[1], name)
        # A link to one file is about the project, so only folder links narrow the diagram.
        return RepoLink(match[1], name, parts[1], "/".join(parts[2:]) if parts[0] == "tree" else "")
    return None


def _client() -> httpx.AsyncClient:
    return httpx.AsyncClient(timeout=httpx.Timeout(15, connect=8), follow_redirects=True, headers={"User-Agent": "collaborative-sheet"})


async def _api(client: httpx.AsyncClient, path: str, missing: str) -> dict:
    headers = {"Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28"}
    if settings.github_token:
        headers["Authorization"] = f"Bearer {settings.github_token}"
    response = await client.get(f"{API}{path}", headers=headers)
    if response.status_code == 200:
        return response.json()
    log.warning("GitHub returned %s for %s", response.status_code, path)
    if response.status_code == 401:
        raise RepoError("GitHub rejected this server's token. Ask the site owner to check GITHUB_TOKEN.")
    if response.status_code == 429 or (response.status_code == 403 and (response.headers.get("x-ratelimit-remaining") == "0" or "retry-after" in response.headers)):
        raise RepoError("GitHub's request limit is used up for now. Try again later.")
    if response.status_code in (403, 404, 451):
        raise RepoError(missing)
    if response.status_code == 409:
        raise RepoError("This GitHub repository is empty.")
    raise RepoError("GitHub is not responding properly. Try again shortly.")


async def _tree(client: httpx.AsyncClient, base: str, link: RepoLink, default: str) -> tuple[str, str, dict]:
    missing = "That branch or folder was not found in the GitHub repository."
    ref = link.ref or default
    try:
        return ref, link.path, await _api(client, f"{base}/git/trees/{quote(ref, safe='')}?recursive=1", missing)
    except RepoError as exc:
        if not link.path or str(exc) != missing:
            raise
    ref = f"{link.ref}/{link.path}"  # branch names may contain slashes
    return ref, "", await _api(client, f"{base}/git/trees/{quote(ref, safe='')}?recursive=1", missing)


def _useful(entry: dict) -> bool:
    path = PurePosixPath(entry["path"])
    name = path.name.lower()
    return (
        entry.get("type") == "blob" and entry.get("mode") != "120000"
        and not SKIPPED_FOLDERS.intersection(path.parts[:-1])
        and not name.startswith(".env")  # sometimes committed by mistake
        and not name.endswith((".lock", ".min.js", ".min.css", ".map", ".snap", "-lock.json", "-lock.yaml"))
    )


def _rank(path: str) -> tuple:
    parts = path.split("/")
    return any(part.lower() in QUIET_FOLDERS for part in parts[:-1]), len(parts), path


def pick_files(entries: list[dict]) -> list[str]:
    """Choose the few files that say most about how the project is built."""
    paths = sorted((entry["path"] for entry in entries if 0 < entry.get("size", 0) <= MAX_BLOB), key=_rank)
    chosen: list[str] = []
    for kind, limit, pattern in KINDS:
        found = [
            path for path in paths
            if path not in chosen and pattern.match(path.rsplit("/", 1)[-1].lower())
            and (kind not in ("entry", "routes") or PurePosixPath(path).suffix.lower() in CODE)
        ]
        chosen += found[:limit]
    return chosen[:MAX_FILES]


def list_files(entries: list[dict]) -> dict:
    """Every path when they fit, otherwise folders with file counts, nearest the root first."""
    paths = [entry["path"] for entry in entries]
    if sum(len(path) + 1 for path in paths) <= MAX_LISTING:
        return {"files": paths}
    folders = Counter(str(PurePosixPath(path).parent) for path in paths)
    lines, size = [], 0
    for folder, count in sorted(folders.items(), key=lambda item: _rank(item[0] + "/")):
        line = f"{folder} ({count} files)"
        size += len(line) + 1
        if size > MAX_LISTING:
            break
        lines.append(line)
    return {"folders": lines, "folders_left_out": len(folders) - len(lines)}


async def _content(client: httpx.AsyncClient, root: str, path: str) -> str:
    try:
        response = await client.get(f"{root}/{quote(path)}")
    except httpx.HTTPError:
        return ""
    if response.status_code != 200 or b"\0" in response.content[:1000]:
        return ""
    return response.text


async def _read(link: RepoLink) -> dict:
    async with _client() as client:
        base = f"/repos/{link.owner}/{link.name}"
        missing = "That GitHub repository was not found. Check the link; only public repositories can be read."
        info = await _api(client, base, missing)
        if info.get("private") is not False:
            raise RepoError(missing)
        base = f"/repos/{info['full_name']}"  # follows renames
        ref, folder, tree = await _tree(client, base, link, info["default_branch"])
        entries = [entry for entry in tree["tree"] if _useful(entry)]
        if folder:
            inside = [entry for entry in entries if entry["path"].startswith(f"{folder}/")]
            if not inside:
                raise RepoError("That branch or folder was not found in the GitHub repository.")
            top = [entry for entry in entries if "/" not in entry["path"]]
            entries = inside + top
        if not entries:
            raise RepoError("This GitHub repository has no readable files.")
        chosen = pick_files(entries)
        root = f"{RAW}/{info['full_name']}/{quote(ref)}"
        contents = await asyncio.gather(*(_content(client, root, path) for path in chosen))
    files, room = {}, MAX_CONTENT
    for path, content in zip(chosen, contents):
        content = content.strip()[: min(MAX_FILE, room)]
        if content:
            files[path] = content
            room -= len(content)
    languages = Counter(suffix for entry in entries if (suffix := PurePosixPath(entry["path"]).suffix.lower()) in CODE)
    return {
        "repository": info["full_name"], "description": (info.get("description") or "")[:500], "topics": (info.get("topics") or [])[:20],
        "branch": ref, "folder_to_focus_on": folder, "code_files_by_extension": dict(languages.most_common(8)),
        "listing_incomplete": bool(tree.get("truncated")), **list_files(entries), "contents": files,
    }


async def read_repository(link: RepoLink) -> dict:
    """A bounded description of the repository. Remembered briefly so follow-ups are quick."""
    saved = _cache.get(link)
    if saved and time.monotonic() - saved[0] < CACHE_SECONDS:
        return saved[1]
    try:
        result = await asyncio.wait_for(_read(link), TIME_LIMIT)
    except (httpx.TimeoutException, asyncio.TimeoutError) as exc:
        raise RepoError("GitHub took too long to answer. Try again.") from exc
    except (httpx.HTTPError, ValueError, KeyError) as exc:
        log.exception("Could not read a GitHub repository")
        raise RepoError("GitHub could not be reached. Try again shortly.") from exc
    _cache[link] = (time.monotonic(), result)
    _cache.move_to_end(link)
    while len(_cache) > CACHE_SIZE:
        _cache.popitem(last=False)
    return result
