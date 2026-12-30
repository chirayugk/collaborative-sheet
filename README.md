# Collaborative Sheet

A working, deliberately bounded collaborative whiteboard MVP. Read sections 1–5 before running the installation commands: they explain the architecture, synchronization contract, data model, and compromises before the implementation workflow.

## 1. Architecture and technology decisions

The application has a dashboard, sheet creation, invitation acceptance, and a shared canvas. Google sign-in gives users a persistent dashboard and owner/member access; existing password-protected sheet links continue to work. Owners can invite collaborators by email using expiring, single-use links. The canvas supports text boxes, image uploads, pen strokes, object erasing, rectangles, ellipses/circles, lines, selection, movement, resizing, local undo/redo, clear, backup export/restore, connection status, and anonymous collaborator indicators. Images are shared and saved with the sheet; PNG, JPEG, WebP, GIF, AVIF, and BMP files up to 2 MiB are supported. Image resizing preserves proportions and rotation is collaborative. Text boxes auto-fit their content, and live collaborator cursors indicate where peers are working.

```
Next.js browser application
  Canvas + native textarea
  Yjs document + browser IndexedDB
          |
          | authenticated custom WebSocket protocol
          v
FastAPI / one process / one collaboration hub
  pycrdt (Yrs, interoperable with Yjs update format)
          |
          | async SQLAlchemy / psycopg
          v
PostgreSQL
  users + memberships + invitations + sheet credentials + durable updates + snapshots + images
```

### Why CRDTs

Yjs provides character-level concurrent text merging, incremental binary updates, duplicate-safe application, and offline merging without a centralized operational-transform history. Python's `pycrdt` uses Yrs to read and merge the same Yjs v1 document updates. Neither side treats an entire sheet as an overwriteable JSON blob.

Alternatives considered:

- Server-owned JSON with version checks is simpler for forms but inadequate for concurrent text and offline editing.
- Operational transformation can work, but requires more sophisticated central transformation/history logic, particularly around reconnects.
- Automerge is a reasonable CRDT alternative. Yjs was selected for mature browser text support, compact updates, and a Python-compatible Rust implementation.
- The standard y-websocket provider is not wire-compatible with this API. This project includes a small custom provider, with explicit durable acknowledgements and cookie authentication, rather than pretending that a generic FastAPI WebSocket is a y-websocket server.

Redis is **not needed** here. Exactly one backend process owns all live rooms. A PostgreSQL advisory lock rejects accidental additional backend processes using the same database. Redis would become useful when introducing several collaboration processes, but pub/sub alone would not solve durable ordering, room ownership, fencing, or recovery. Scale by designing those guarantees together, not by merely adding Redis.

### Realistic boundaries

- This is an MVP for small shared sheets, not an infinite-canvas editor or Google Docs replacement.
- Target 2–20 active collaborators on a small document. Hard limits: 32 connections per room, 64 loaded rooms, 2 MiB encoded CRDT state/update, 2 MiB per uploaded image, 40 megapixels per image in the browser, 1,000 rendered elements, and 2,048 points per stroke.
- Idle rooms are removed after 60 seconds. Browser rendering is capped to defend against malformed data; element-count and text-length limits are UI constraints, not a complete server-side CRDT schema validator.
- The eraser deletes whole objects, not individual stroke pixels.
- Canvas keyboard shortcuts: `V` Select, `T` Text, `P` Pen, `E` Eraser, `R` Rectangle, `C` Circle, `L` Line, `Esc` Select, `Ctrl/Command+Z` Undo, `Ctrl/Command+Y` or `Ctrl/Command+Shift+Z` Redo, `Delete`/`Backspace` Delete selected, `Shift+C` Clear all (confirmation required), `I` Add image, `K` Ink color, `Shift+I` Restore backup, `Shift+B` Export backup, and `?` show/hide shortcuts. Tool/action shortcuts pause while typing in text or form fields.
- Circles are created using the Circle tool; equal width/height gives a circle, otherwise an ellipse.
- The canvas is a fixed 1600 × 1000 logical surface, responsively displayed. There is no pan/zoom or infinite world.
- Text is edited in a lightweight inline textarea over the selected text box, not a rich-text/contenteditable engine. IME-heavy editing is not specifically optimized.
- Presence identifies browser connections, not verified people. Multiple tabs count separately. Remote cursors and activity labels are ephemeral and are not saved with the sheet.
- Undo is local to this browser session and tracks locally originated transactions. It is not a permanent version-history feature.
- Password recovery/rotation and collaborator removal are not included. Anyone who unlocks a sheet with its password and signs in can add it to their dashboard; owners can invite collaborators by email.
- Latency cannot be zero. Offline availability cannot imply immediate server durability.

## 2. Synchronization and conflict resolution

### Shared document

The root `elements` is a `Y.Map`. Each element is a nested `Y.Map` with a stable unique ID:

- `kind`: pen, rect, ellipse, line, or text.
- `frame`: atomic `{x,y,w,h}` geometry.
- `color`: validated hex color for rendering.
- `text`: `Y.Text`, for character-level collaborative editing.
- `points`: `Y.Array` of relative points for pen strokes.
- `imageId`: sheet-scoped uploaded image ID; the image bytes are stored separately in PostgreSQL.
- `rotation`: optional image angle in radians; older image elements default to zero rotation.

Image bytes are not embedded in Yjs updates or `.yjs` exports. A database backup includes them; restoring a `.yjs` export alone does not.

Independent objects and independent text insertions merge. Simultaneous changes to the same scalar/map key resolve deterministically according to Yjs CRDT ordering, **not wall-clock last-write order**. Geometry is one atomic frame to avoid a width from one edit being combined with a position from another. Concurrent moves converge to one frame; both movement intentions are not necessarily preserved. Deleting an element removes it from the root; concurrent edits to its old nested object do not automatically resurrect it. Clear deletes currently observed elements; genuinely concurrent new elements can survive.

### Initial connection and reconnect

1. The user unlocks the sheet over HTTP and receives an HttpOnly, sheet-scoped, signed, expiring cookie, or the backend authorizes a signed-in member using their account session.
2. The browser restores its Yjs document from IndexedDB **after access verification**.
3. The provider checks the session and opens a WebSocket. The server verifies origin, sheet identity, cookie signature, and expiration before accepting editing traffic.
4. The server loads its latest durable snapshot and remaining update log if the room is not already in memory.
5. The server sends a durable document update and its state vector.
6. The browser merges that update, then sends `encodeStateAsUpdate(localDoc, serverVector)`. This includes offline edits unknown to the server.
7. Subsequent local updates are merged into an incremental update approximately every 50 ms. The server groups incoming updates approximately every 40 ms.
8. A reconnect repeats the exchange. Duplicate updates are safe; state-vector synchronization does not depend on having received every previous acknowledgement.

The server initially sends a full durable document rather than a second client-vector negotiation. That bounds protocol complexity for small sheets; normal traffic remains incremental. A future optimization can add a two-way vector handshake for larger documents.

### Persistence contract

The hub applies a batch to a **candidate** document. It does not mutate the live durable document in advance. A single PostgreSQL transaction appends the merged batch. Only after commit does the server replace its durable document, broadcast the update, and acknowledge contributing messages.

Consequences:

- Local interaction is immediate.
- Remote visibility generally follows database commit, adding a small intentional durability delay.
- `Saved to server` means all currently tracked local changes have received successful commit acknowledgements.
- A disconnect before an acknowledgement is ambiguous; the client safely resends a CRDT diff after reconnecting.
- If PostgreSQL is unavailable, clients continue editing locally. The server does not acknowledge success or broadcast uncommitted edits. Connections are closed and later reload the room from PostgreSQL, handling ambiguous commit outcomes.
- Server crashes can lose pending in-memory batches, but clients retain their local document and retry. Do not erase browser storage while unsaved changes remain.
- Image uploads are stored as sheet-scoped PostgreSQL assets and referenced by ID in the shared CRDT document. They use the same password-protected access cookie as the sheet.

The server never uses state-vector equality alone to discard an update: deletion sets are important even when state vectors are unchanged.

### Protocol

Client JSON messages: `{type:"update", seq: positiveInteger, data: base64YjsV1Update}` and ephemeral `{type:"activity", x, y, selected, label, action}`.

Server messages:

- `sync`: `update`, `vector`, your anonymous connection ID, and negotiated protocol features.
- `update`: committed incremental `data`.
- `ack`: committed client `seq`.
- `presence`: current peer IDs and ephemeral cursor/activity details.
- `error`: human-readable message.

Binary CRDT payloads are base64-encoded inside JSON for a small and inspectable protocol. This adds roughly 33% binary-size overhead. Binary framing is a sensible next optimization, not necessary for this bounded MVP. Standard WebSocket ping/pong is handled by Uvicorn.

## 3. CAP, convergence, and durability

**Consistency**, in CAP, means a single-copy/linearizable view: a successful read observes an appropriate latest write as if operations happened on one authoritative copy.

**Availability**, in CAP, means requests reaching nonfailed nodes complete successfully rather than being refused or waiting indefinitely for another partition.

**Partition tolerance** means continuing to handle network partitions. Real distributed deployments must assume partitions can happen.

During a partition, a distributed system cannot guarantee both linearizable consistency and full availability for all requests. CA, CP, and AP are descriptions of tradeoffs, not three independent switches that can all be enabled. **This application does not claim CA during a partition.**

There are two distinct layers:

- **Editing layer:** available local editing and eventual CRDT convergence when communication resumes. It does not provide linearizable cross-user reads while disconnected. Two offline users can edit the same Y.Text and their character operations merge on reconnect. Same-key geometry conflicts have deterministic winners.
- **Durability layer:** PostgreSQL is the single authoritative durable store. The server sacrifices durable-write availability when that database cannot be reached. It will not display a successful durable acknowledgement merely because a local CRDT changed.

CRDT convergence says replicas with the same valid operations eventually agree. It says nothing about whether operations survived disk failure. PostgreSQL commits provide database durability under its configured storage guarantees. IndexedDB provides a useful local retry cache, not a backup guarantee: browser storage can be evicted, disabled, cleared, or lost with a device.

No implementation can promise prevention of all permanent data loss. This project reduces risk through commit-before-ack, automatic resend, atomic snapshots, a persistent Docker volume, and local caching. Production requires tested backups, durable storage, PostgreSQL WAL/PITR if needed, restore drills, and operational monitoring. Export a `.yjs` backup for an additional user-controlled copy.

The two browser tabs should start from the same existing text before testing offline edits. Reopening a protected sheet from a completely offline browser is intentionally blocked by session verification; editing already-open authorized tabs remains available. This prioritizes the access gate over offline reopening convenience.

## 4. Database design

| Table | Purpose |
| --- | --- |
| `sheets` | 32-character cryptographically random UUID-derived primary key and creation timestamp. |
| `sheet_credentials` | One-to-one sheet FK/PK and Argon2id password hash. No plaintext password. |
| `collaborative_updates` | Global bigint update ID, sheet FK, bytea Yjs update batch, and commit-associated creation timestamp. Composite `(sheet_id,id)` index supports recovery scans. |
| `document_snapshots` | One current snapshot per sheet, bytea CRDT state, covered update watermark, and snapshot timestamp. |
| `sheet_images` | Uploaded PNG, JPEG, WebP, GIF, AVIF, or BMP bytes (maximum 2 MiB per file), referenced by shared image elements. |
| `users` | Google account subject, verified email, display name, and optional avatar. |
| `sheet_memberships` | Persistent user-to-sheet access with owner/editor roles. |
| `sheet_invitations` | Hashed one-time invite tokens, recipient email, expiry, and acceptance state; raw tokens are emailed, not stored. |

Foreign keys use cascade delete. The snapshot watermark intentionally is not a foreign key to an update row: covered update rows are deleted.

Every 100 committed batches, the server writes/replaces the current snapshot and deletes covered log rows **in the same transaction**. A crash sees either the old snapshot plus log or the new snapshot with covered rows removed. Recovery loads the snapshot, then ordered log rows above its watermark.

Compaction bounds the number of log rows but does not make CRDT history free. Long-lived churn can still grow document state; this MVP imposes a size limit. A future archival/reset workflow would need coordinated migration to a fresh document epoch, not unsafe deletion of CRDT causal metadata.

Presence is ephemeral. There is no active-session table: signed access cookies expire, WebSocket connections are in memory, and presence resets correctly after restart. There is no server-side logout/revocation list in this MVP.

## 5. Project map and implementation sequence

- `backend/app/config.py`: validated environment settings.
- `backend/app/security.py`: password hashing, access tokens, origin checks, in-process rate limiting.
- `backend/app/models.py`, `database.py`: SQLAlchemy schema and async sessions.
- `backend/app/collaboration.py`: recovery, rooms, candidate application, batching, snapshots, durable broadcasts, presence, idle eviction.
- `backend/app/main.py`: HTTP endpoints, WebSocket validation, lifecycle, single-worker guard.
- `backend/alembic`: ready-to-run migrations, initialized already.
- `backend/tests`: real-PostgreSQL API/WebSocket integration tests.
- `frontend/app`: three Next.js routes and shared styles.
- `frontend/lib/provider.ts`: custom Yjs WebSocket provider and retry/ack logic.
- `frontend/lib/document.ts`: document schema, geometry, rendering guards.
- `frontend/components`: canvas, text editor, IndexedDB/session workspace.
- `frontend/tests`: browser-to-browser CRDT and access tests.
- `docker-compose.yml`: local PostgreSQL, backend, and frontend for Docker-based development.
- `compose.production.yml`, `deploy/Caddyfile`: optional HTTPS single-replica deployment.

The logical build sequence embodied by these files is configuration → schema/migration → authentication → CRDT hub/persistence → provider → canvas/text editor → end-to-end validation. All files are complete; do not scaffold over them.

## 6. Windows installation from zero

Use Windows 11 or a supported Windows 10 installation. The commands below are **PowerShell**, not Command Prompt. Replace example directory choices if necessary. Keep the project outside OneDrive to avoid file-watcher and volume problems.

### 6.1 Install tools

Open **PowerShell as Administrator**. Windows Package Manager (`winget`) ships through Microsoft's App Installer. If `winget` is unavailable, install/update App Installer from Microsoft Store, then reopen PowerShell.

```
winget install -e --id Python.Python.3.12 --accept-package-agreements --accept-source-agreements
winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements
winget install -e --id Git.Git --accept-package-agreements --accept-source-agreements
winget install -e --id Microsoft.VisualStudioCode --accept-package-agreements --accept-source-agreements
wsl --install
winget install -e --id Docker.DockerDesktop --accept-package-agreements --accept-source-agreements
```

Restart Windows if requested. Open Docker Desktop, accept its applicable license terms, and enable the WSL 2 engine. Docker Desktop should report that its engine is running. Enable CPU virtualization in firmware if Docker/WSL reports it is disabled.

Open a **new regular PowerShell terminal** so PATH changes are visible:

```
py -3.12 --version
node --version
npm.cmd --version
git --version
docker --version
docker compose version
code --version
```

Python 3.12 and Node 22 or a newer supported LTS are recommended. `npm.cmd` avoids the common Windows PowerShell script-execution-policy problem with `npm.ps1`.

Install optional VS Code extensions:

```
code --install-extension ms-python.python
code --install-extension ms-python.vscode-pylance
code --install-extension ms-azuretools.vscode-docker
```

### 6.2 Create the project directory and materialize files

In a regular PowerShell terminal:

```
New-Item -ItemType Directory -Force "$HOME\Projects\collaborative-sheet"
Set-Location "$HOME\Projects\collaborative-sheet"
git init
```

Save each supplied file using the relative path in this deliverable. If you saved the entire JSON object as `project.json` in this directory, this standard-library script safely materializes its files without manually copying each one:

```
@'
import json
from pathlib import Path, PurePosixPath
root = Path.cwd().resolve()
project = json.loads(Path('project.json').read_text(encoding='utf-8-sig'))
for name, content in project['files'].items():
    relative = PurePosixPath(name)
    if relative.is_absolute() or '..' in relative.parts or '\\' in name or ':' in name:
        raise ValueError('Unsafe path: ' + name)
    path = root.joinpath(*relative.parts)
    if not path.resolve().is_relative_to(root):
        raise ValueError('Path escapes project')
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding='utf-8')
print('Project files written')
'@ | py -3.12 -
```

Then:

```
code .
```

The rest of the guide assumes the supplied files exist here.

### 6.3 Run the complete app with Docker (optional)

From the project root, create a local environment file and generate a strong signing key:

```powershell
Copy-Item .env.example .env
$bytes = New-Object byte[] 48
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$rng.GetBytes($bytes)
$secret = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
$rng.Dispose()
$content = (Get-Content .env -Raw).Replace('replace-with-at-least-32-random-characters', $secret)
[System.IO.File]::WriteAllText((Join-Path $PWD '.env'), $content, [System.Text.Encoding]::ASCII)
docker compose up --build -d
docker compose ps
```

Once all three services are running, open `http://localhost:3000`. The API is also available at `http://localhost:8001/docs`. PostgreSQL is published on port `5433` for optional host-based development. To stop the app while retaining sheets, run `docker compose down` (do not add `-v`, which deletes the database volume). The sample PostgreSQL password is for local development only.

### 6.4 Root environment and PostgreSQL — Terminal A, project root

```
Set-Location "$HOME\Projects\collaborative-sheet"
Copy-Item .env.example .env
$secret = py -3.12 -c "import secrets; print(secrets.token_urlsafe(48))"
$content = Get-Content .env -Raw
$content = $content.Replace('replace-with-at-least-32-random-characters', $secret.Trim())
[System.IO.File]::WriteAllText((Join-Path $PWD '.env'), $content)
Copy-Item .env backend\.env
Copy-Item frontend\.env.example frontend\.env.local
docker compose up -d db
docker compose ps
```

The supplied local PostgreSQL password is explicitly development-only. Change it before nonlocal use, keeping `POSTGRES_PASSWORD` and `DATABASE_URL` consistent. The backend reads `backend/.env`; Docker Compose reads root `.env`; Next reads `frontend/.env.local`. The initial copy keeps local values aligned. Avoid spaces or URL-reserved characters in the simple example DB password, or URL-encode the password within `DATABASE_URL`.

### 6.5 Python environment and migrations — Terminal A, backend directory

```
Set-Location "$HOME\Projects\collaborative-sheet\backend"
py -3.12 -m venv .venv
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
pip install -r requirements.txt
alembic upgrade head
alembic current
```

Select `backend/.venv/Scripts/python.exe` as VS Code's Python interpreter.

**Alembic is already initialized in the supplied project.** Do not run `alembic init alembic` over it. That command is only the scaffolding step used in a blank project; the included `alembic.ini`, environment, revision template, and initial migration replace that step. For future model changes, run `alembic revision --autogenerate -m "describe change"`, review the generated migration, then `alembic upgrade head`.

### 6.6 Frontend dependencies — Terminal B, frontend directory

Open a second regular PowerShell terminal:

```
Set-Location "$HOME\Projects\collaborative-sheet\frontend"
npm.cmd install
npm.cmd run typecheck
```

The Next.js project is already initialized by the supplied `package.json`, `tsconfig.json`, `next.config.mjs`, and `app` directory. **Do not run create-next-app over it.** `npm install` is the initialization/dependency step for this existing source tree. It writes `package-lock.json`; commit that generated lockfile after validation. The Python CRDT dependency permits compatible 0.12 patch releases for wheel availability; capture a tested `pip freeze` lock for deployment reproducibility.

### 6.7 Start FastAPI — Terminal A, backend directory

With the virtual environment active:

```
uvicorn app.main:app --host 127.0.0.1 --port 8000 --workers 1 --ws-max-size 3145728 --no-proxy-headers
```

Leave this terminal running. The single-worker restriction is essential. During development, you can use `--reload` instead of `--workers 1`, but explicit stop/start is easier to reason about for restart tests.

API documentation: `http://localhost:8000/docs`. Interactive POSTs there need an allowed Origin; use the frontend or explicitly include `Origin: http://localhost:3000` in scripted requests.

### 6.8 Start Next.js — Terminal B, frontend directory

```
npm.cmd run dev
```

Leave it running. Open `http://localhost:3000`.

**Always use `localhost` consistently.** Mixing `127.0.0.1` and `localhost` in browser URLs causes cookie/origin mismatches. FastAPI can bind to 127.0.0.1 while the browser still addresses it as localhost.

### 6.9 Smoke test — Terminal C, project root

```
Set-Location "$HOME\Projects\collaborative-sheet"
Invoke-RestMethod http://localhost:8000/api/health
Start-Process http://localhost:3000
```

Create a sheet, set a password of at least eight characters, copy its generated URL, and open it. Open the same URL in a private browser window, enter the password, and start editing. A second ordinary tab may already have the sheet cookie and skip the password screen; private windows use separate cookies.

### 6.10 Another computer on your LAN

For LAN testing, use your Windows machine's LAN address consistently in both browser URLs and environment values. For example, set `ALLOWED_ORIGINS=http://192.168.1.50:3000` in `backend/.env`, and `NEXT_PUBLIC_API_URL=http://192.168.1.50:8000` in `frontend/.env.local`. Restart both processes. Bind FastAPI with `--host 0.0.0.0`. Allow ports 3000 and 8000 through Windows Firewall **only on a trusted private network**.

Do not expose this plaintext HTTP setup to the public Internet. Production needs HTTPS/WSS.

## 7. Testing and validation

### Automated backend integration tests

These use the configured real PostgreSQL database. They create a temporary sheet and delete its DB rows. **Stop the running backend first**, because the one-process advisory lock also applies to tests. Keep PostgreSQL running.

Terminal A, backend directory:

```
Set-Location "$HOME\Projects\collaborative-sheet\backend"
.\.venv\Scripts\Activate.ps1
pytest -q
```

For isolated CI, configure `DATABASE_URL` to a separate test database and run its migrations before pytest. Tests cover password rejection, access cookies, authenticated WebSockets, durable acknowledgements, reconnect state, missing authentication, origins, and oversized requests. They do not replace the crash/restart procedures below.

Restart the backend after pytest.

### Automated browser test

Start both app servers and PostgreSQL. In another PowerShell terminal:

```
Set-Location "$HOME\Projects\collaborative-sheet\frontend"
npx.cmd playwright install chromium
npm.cmd run test:e2e
```

The browser test creates a sheet, unlocks a second isolated context, rejects a wrong password, verifies CRDT text interoperability, edits text offline and online, checks merged text, draws a stroke, compares rendered canvases, and refreshes. Test-created sheets remain available for investigation; the test database is preferable for repeated runs. Initial Next development compilation can make the first test slow; open the create route once first if necessary.

### Manual acceptance checklist

1. Create a sheet with a long password; verify the URL has a 32-character ID and no password.
2. Open it in a private browser; wrong password must fail, correct password must work.
3. Open two or three tabs. The connection count should match active sockets.
4. Create a text box with Text, then click the canvas. The editor focuses automatically; type directly. Verify its frame grows and shrinks with the text. On other tabs use Select and click the same box.
5. Type into the same box in two tabs concurrently. Add text at different positions; verify convergence.
6. Draw simultaneously in different tabs. Both strokes should survive.
7. Create rectangles, circles, and lines. Drag with Select; resize using the blue corner. Select an image and rotate it with the rotation handle or Rotate image button. Drag the same object in two tabs and verify that both eventually display the same winning frame; confirm live cursors and activity labels are visible.
8. Erase an object. Verify disappearance remotely. Undo/redo locally and verify synchronized effects.
9. Clear the canvas and undo. Concurrent new elements may survive clear by design.
10. Wait for `Saved to server`, refresh one browser, and verify recovery.
11. Disable networking for one already-open tab using browser devtools or Playwright. Edit text and draw locally. Edit the other tab. Restore networking and verify a merged result and durable status.
12. While offline, export a `.yjs` backup. Restore it into a new sheet to test user-controlled recovery. Restore merges rather than replacing a sheet.
13. Wait for durable status, stop FastAPI with Ctrl+C, and start it again. Tabs should reconnect and recover.
14. Stop FastAPI, close the tabs, restart it, and reopen the URL. This tests database recovery instead of merely obtaining state from an already-running browser.
15. From project root run `docker compose restart db`. Connections may drop while persistence is unavailable. Keep tabs open; local edits should synchronize after recovery. For a clean infrastructure restart test, restart FastAPI too so its database advisory-lock guard is reacquired.
16. For a longer outage run `docker compose stop db`, edit in an open tab, then `docker compose start db`; verify no false Saved acknowledgement during the outage and later recovery.
17. With fresh cookies, GET `/api/sheets/ID/session` must return 401. A raw WebSocket without the access cookie or with an untrusted Origin must be rejected before editing.
18. Run `docker compose down` followed by `docker compose up -d db`, restart FastAPI, and check recovery. **Do not use `down -v`**, which intentionally deletes the database volume.
19. Snapshot test: make over 100 separated editing batches, then inspect the snapshot and logs using the SQL commands below. Stop all browsers and backend, restart, and verify recovery.

Inspect storage from project root:

```
docker compose exec db psql -U sheet -d collaborative_sheet -c "SELECT count(*) FROM sheets;"
docker compose exec db psql -U sheet -d collaborative_sheet -c "SELECT sheet_id, count(*) FROM collaborative_updates GROUP BY sheet_id;"
docker compose exec db psql -U sheet -d collaborative_sheet -c "SELECT sheet_id, last_update_id, octet_length(data) FROM document_snapshots;"
```

The credential table should contain strings beginning with an Argon2 encoding such as `$argon2id$`, never your password.

## 8. Performance and benchmarking

For small sheets on a healthy LAN, an initial target is local visual response within one animation frame and typical remote visibility around 80–200 ms, with p95 below 300 ms at 10 active users. These are **targets, not measured guarantees**. Disk latency, CPU, document size, browser throttling, Wi-Fi, and WAN RTT change the result.

Relevant choices:

- Immediate local CRDT editing.
- Incremental network messages batched every 50 ms.
- Server batching around 40 ms and one database transaction per busy-room batch, not one transaction per keystroke.
- Canvas redraw scheduling through requestAnimationFrame; deep CRDT events coalesce before React is notified.
- Text updates are minimal prefix/suffix edits on Y.Text, not whole-field replacements.
- Idle room eviction, message limits, backpressure thresholds, reconnect jitter, and capped document size.
- PostgreSQL composite recovery index and periodic atomic compaction.

Important performance limitation: the correctness-first Python implementation clones a small CRDT document to isolate candidate changes, validates encoded size, and serializes room flushes through a single hub loop. It is not intended for hundreds of active rooms. Slow database commits or slow-client timeouts can increase global latency. Profile before replacing this with per-room workers/queues and carefully preserved lifecycle/commit semantics.

Benchmark procedure:

1. Use a production frontend build (`npm run build`, then `npm run start`) to exclude dev compilation overhead.
2. Open 2, 5, 10, then 20 independent browser contexts against one sheet.
3. Type at 5–10 characters/sec per client; draw strokes and drag shapes concurrently.
4. In browser devtools Network → WS, measure send-to-ack intervals and remote update arrival intervals. This measures commit acknowledgement latency on a single clock; true one-way cross-machine measurements require synchronized clocks or an instrumented echo probe.
5. Record p50/p95/p99, message sizes, backend CPU/RAM, database transaction rate, and event-loop stalls. Test a fresh sheet and one near the size limit.
6. Repeat with 50/150 ms network delay, disconnects, and a deliberately stopped database.
7. Verify final rendered state and text are equal, not merely that throughput is high. Compare server recovered state after all tabs close.

## 9. Security considerations

Implemented:

- Argon2id password hashing with bounded concurrent hashing jobs.
- Validated password lengths, generated sheet identifiers, and no passwords in URLs.
- HttpOnly, sheet-path-scoped signed access cookies. Cookies use SameSite=Lax locally and SameSite=None with Secure in HTTPS deployments, allowing a separately hosted frontend and API to share access. Cookie lifetime and established WebSocket lifetime are enforced.
- Google ID tokens are verified by the backend against the configured OAuth client ID; account sessions use a separate signed HttpOnly cookie. Invitation tokens are random, hashed at rest, recipient-email checked, single-use, and expire after seven days.
- Cookie credentials on both HTTP and WebSocket connections, explicit origin checks, and explicit credentialed CORS allowlist.
- Rate limits for creation, password attempts, connection establishment, and per-WebSocket traffic.
- Bounded HTTP bodies, WebSocket payloads, queued data, document state, clients, rooms, and browser rendering.
- CRDT parser validation before commit. A malformed update is rejected without modifying the durable room document.
- Parameterized SQLAlchemy operations and no user-supplied HTML rendering.
- No access token in a URL, browser localStorage, or WebSocket query string.
- No secrets committed; `.env` files are ignored.

Scope and limitations:

- The link plus password is a shared capability; anyone possessing it can edit or clear the sheet. There is no per-person audit trail.
- UI limits do not amount to a full server semantic validator for arbitrary Yjs object graphs. An authorized malicious collaborator can vandalize their sheet and stress CRDT decoding within limits. Stronger untrusted multi-tenant hosting needs parser isolation/resource quotas, stricter schema policies, and abuse controls.
- Rate limits are per process and best-effort. Behind Caddy, `--no-proxy-headers` means application IP limits intentionally see the proxy IP and become conservative aggregate limits. Add trusted-proxy configuration plus an edge limiter before public scale; do not blindly trust arbitrary forwarded headers.
- Signed tokens cannot be individually revoked in this MVP. Rotating SECRET_KEY invalidates all HTTP sessions; restart the backend to close existing sockets as well.
- IndexedDB contains documents previously authorized on that device, without application-level encryption. HttpOnly cookies do not encrypt browser storage. Clear site data on a shared device after use, but only after exporting or confirming durable saves.
- A currently authenticated browser is trusted. XSS on the application origin could operate with its authority even though it cannot read the HttpOnly cookie.
- There is no deletion API, password recovery, or password-change endpoint. Implement ownership/revocation policy before adding those features.
- Local HTTP is only for local development. Use HTTPS/WSS for deployment.
- Review dependency advisories and update to patched versions before public launch. Install the allowed patch versions, validate, and commit generated lockfiles.

## 10. Optional single-host HTTPS deployment

A Linux VPS with Docker Compose, a domain, and open ports 80/443 is the simplest production-shaped deployment. This is a single-backend/single-database deployment, not a highly available cluster.

1. Point a DNS A/AAAA record at the server.
2. Copy the project onto it without local secrets, node_modules, or virtual environments.
3. Create root `.env` from `.env.example` and set a strong URL-safe PostgreSQL password, random SECRET_KEY, and `DOMAIN=sheet.example.com`.
4. Do not run the local compose stack on the same deployment host unless you intentionally isolate it. Both compose files default to the same project volume names.
5. Run from project root:

```
docker compose -f compose.production.yml up -d --build
docker compose -f compose.production.yml logs -f backend proxy
```

Caddy obtains TLS certificates and proxies both Next.js and `/api/*` on one origin. The browser uses same-origin API paths because the frontend is built with an empty `NEXT_PUBLIC_API_URL`. Caddy supports WebSocket upgrade forwarding automatically. Backend cookies are Secure and the only allowed origin is the HTTPS domain. PostgreSQL is not published to the host.

If hosting the frontend and API on different sites, set `COOKIE_SECURE=true` on the HTTPS API and set `ALLOWED_ORIGINS` to the exact frontend origin. Build the frontend with `NEXT_PUBLIC_API_URL` pointing to the API. Browsers that block third-party cookies may still prevent access; proxying the API through the frontend origin is the most compatible setup.

The backend image applies Alembic migrations before starting. For production updates, take a backup first, review migrations, then rebuild. Keep exactly one backend container/worker. Do not scale backend replicas with this architecture.

`NEXT_PUBLIC_*` values are build-time frontend values. Changing them requires rebuilding the frontend, not merely restarting a container.

### Backup and restore

Use PostgreSQL-native backups stored outside the VPS and Docker volume. Example commands on the server, from project root, using the production compose file:

```
docker compose -f compose.production.yml exec db sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc -f /tmp/sheet.dump'
docker compose -f compose.production.yml cp db:/tmp/sheet.dump ./sheet.dump
```

Protect `sheet.dump`: it contains all document contents and password hashes. Upload it to encrypted off-host backup storage and verify restoration into a separate database. Do not rely on a live filesystem copy of a PostgreSQL volume as a consistent backup. Use WAL/PITR for tighter recovery-point objectives.

Example restore into a deliberately empty replacement database after stopping application traffic:

```
docker compose -f compose.production.yml cp ./sheet.dump db:/tmp/sheet.dump
docker compose -f compose.production.yml exec db sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists /tmp/sheet.dump'
```

This replaces database objects/data. Test it on a disposable deployment first. Restart the backend after database restore so no old in-memory room remains authoritative.

Monitor disk space, backup age, database health, commit latency, authentication failures, room/message limit errors, and reconnect frequency. The health endpoint checks the database, not just process liveness.

## 11. Troubleshooting

**PowerShell refuses npm or activation scripts:** use `npm.cmd` and `npx.cmd`. For activation use `Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass`; this applies only to the current terminal. Alternatively invoke `.venv\Scripts\python.exe` directly.

**Docker engine cannot start:** finish WSL setup, reboot, enable virtualization, and confirm Docker Desktop uses WSL 2. Check `docker info`.

**Database connection refused:** run `docker compose ps` and `docker compose logs db`; wait for healthy status. Check port 5432 is not occupied by another PostgreSQL.

**Database authentication fails after changing .env:** PostgreSQL initialization variables only create credentials on the first volume initialization. Change the existing role password with SQL, or deliberately recreate a disposable development volume. `docker compose down -v` deletes all sheets.

**Backend says SECRET_KEY is missing/short:** run from the backend directory and check `backend/.env`. Generate a real random value rather than leaving the example text.

**Use one backend process:** the in-process collaboration hub is not shared across multiple backend replicas. Render or another platform should run one backend instance. Add external coordination or a distributed hub before increasing replicas.

**Unlock works but WebSocket fails:** inspect the browser WS request and backend logs. Use localhost consistently, check ALLOWED_ORIGINS, ensure cookie Secure is false for local HTTP, and use WSS with HTTPS. Confirm the reverse proxy forwards `/api` without stripping it.

**HTTP 429:** wait a minute. The demo has conservative limits; automated loops and several users behind a proxy can share an IP quota.

**No Text editor:** choose Text and click the canvas, or Select and click an existing text box. The inline text editor should focus automatically.

**Canvas interaction seems inaccurate:** hit-testing is bounding-box based, intentionally lightweight. Select overlapping objects from visually exposed areas; there is no layer panel.

**Not yet saved to server persists:** check backend logs and PostgreSQL health. Keep the tab open, restore connectivity, and export a backup. Never interpret a locally visible change as a server-committed change.

**Document size limit reached:** export the local document first. A rejected oversize document is retained locally and the provider stops automatic reconnects on close code 1009 to avoid a rejection loop. Reduce content, then reload to retry; CRDT history may still exceed the cap. If so, export for recovery and migrate visible content to a fresh sheet. This MVP does not silently discard old CRDT metadata to make space.

**Node build differs from development:** run `npm run typecheck` and `npm run build`. Use a supported Node LTS. Clear `.next` after changing build-time environment values if necessary.

**Python CRDT wheel install fails:** upgrade pip and use 64-bit Python 3.12. `pycrdt` needs a compatible platform wheel; a source build needs a Rust toolchain. WSL 2 with Python 3.12 is an alternative if a particular Windows/Python architecture has no available wheel.

**Clipboard fails on LAN HTTP:** some browsers require a secure context. Copy the displayed creation link manually; production HTTPS enables clipboard access.

**Local IndexedDB unavailable/private storage restricted:** use a normal browser profile and allow site storage. Browser-local persistence is best-effort and depends on browser policy.

## 12. Operational checklist before broader use

- Validate browser tests and manual database-restart tests on your target versions.
- Commit generated dependency locks; scan and update dependencies.
- Use HTTPS, real secrets, a strong shared password, and nonpublic PostgreSQL.
- Establish backup and restore drills and a retention policy.
- Add edge abuse protection and trusted proxy configuration for public traffic.
- Add ownership/password rotation/revocation if collaborators are not equally trusted.
- Benchmark the bounded single-process hub before increasing capacity.
- Treat multi-worker support as an architectural change requiring durable room ownership, fan-out, fencing, and recovery tests.

## 13. Google accounts and email sharing

Google sign-in is implemented with Google Identity Services in the browser and Google ID-token verification in the backend. The backend creates or updates the local account from Google's verified subject and email, then sets a signed, HttpOnly session cookie. Google tokens are not stored in browser localStorage. The first sign-in creates the account; subsequent sign-ins use the same flow.

To enable it:

1. Create a Google OAuth **Web application** client ID in Google Cloud. Add the deployed frontend origin (or `http://localhost:3000` for local work) under authorized JavaScript origins.
2. Set `GOOGLE_CLIENT_ID` in the project-root `.env`. Docker passes this value to the backend and embeds the public client ID in the frontend build.
3. Configure the database migration by restarting/rebuilding the backend; its container runs `alembic upgrade head` before starting.

To enable invitations, set `SMTP_HOST`, `SMTP_PORT` (normally `587`), `SMTP_USERNAME`, `SMTP_PASSWORD`, and `SMTP_FROM`. The SMTP account must permit authenticated STARTTLS mail. In production, also set `DOMAIN` and use the same OAuth client ID for both frontend and backend. `compose.production.yml` requires the Google and SMTP settings to avoid deploying an unusable sign-in/invitation UI. Never commit `.env` or paste credentials into source code.

For a separately hosted frontend such as Vercel, configure `NEXT_PUBLIC_GOOGLE_CLIENT_ID` in the frontend project and redeploy; configure `GOOGLE_CLIENT_ID`, `FRONTEND_URL`, and SMTP variables in the backend environment. Set `ALLOWED_ORIGINS` to the exact frontend origin and enable Secure cookies over HTTPS.

Signed-in users creating a sheet become its owner and see it in **Your sheets**. A signed-in user unlocking an existing password-protected sheet can add it to their dashboard; for legacy ownerless sheets, the first account to join becomes owner. Owners can send email invitations. The email has a **Join sheet** button; invitees must sign in with the invited Google account within seven days and are then taken straight to the sheet; the raw one-time token is only in the email URL, while the database stores its SHA-256 hash. Invitations do not disclose the sheet password. Existing password links and guest access continue to work.

## Hosting: Render (backend) + Vercel (frontend)

**Render web service** (Docker, root directory `backend`), environment:

- `DATABASE_URL`: the Render PostgreSQL *internal* URL (`postgres://` is normalized automatically).
- `SECRET_KEY`: at least 32 random characters.
- `ALLOWED_ORIGINS`: your Vercel URL(s), comma separated. `https://collaborative-sheet*.vercel.app` previews are also accepted.
- `COOKIE_SECURE=true`, `GOOGLE_CLIENT_ID`, `FRONTEND_URL` (your Vercel URL).
- Invitation email: `BREVO_API_KEY` + `SMTP_FROM` (a sender address verified in Brevo; no domain of your own needed), or `RESEND_API_KEY` + `SMTP_FROM` (needs a domain verified in Resend; the default `onboarding@resend.dev` only delivers to your own address). Both send over HTTPS, so they work on Render's free tier, which blocks outbound SMTP ports. Elsewhere you can use `SMTP_HOST`, `SMTP_PORT` (587 STARTTLS or 465 SSL), `SMTP_USERNAME`, `SMTP_PASSWORD`, `SMTP_FROM`. Without any of these, inviting still works: the owner gets a copyable one-time link to send themselves.

On start the container runs `python migrate.py` (Alembic with a 15 s `lock_timeout`; if another session blocks a schema change, it logs the blocker, terminates sessions stuck *idle in transaction*, and retries), then Uvicorn binds `$PORT`. A migration that still cannot get its lock fails the deploy quickly with the blocker in the log instead of hanging until Render's port-scan timeout.

**Vercel project** (root directory `frontend`), environment:

- `NEXT_PUBLIC_API_URL`: the Render URL, e.g. `https://collaborative-sheet-d6aq.onrender.com`. **Required**: on `*.vercel.app` HTTP calls go through the `vercel.json` rewrite (so the session cookie is first-party), but WebSockets cannot be rewritten by Vercel, so the editor connects to this URL directly using a short-lived ticket from `/api/sheets/{id}/session`.
- `NEXT_PUBLIC_GOOGLE_CLIENT_ID`: same client ID as the backend. Add the Vercel URL to the OAuth client's authorized JavaScript origins.

Keep the Render hostname in `frontend/vercel.json` in step with `NEXT_PUBLIC_API_URL`.

## AI features

Set `OPENAI_API_KEY` on the **backend** to turn these on. Without it, the AI controls stay hidden and the sheet works as before.

| Feature | Where | Sent to OpenAI |
| --- | --- | --- |
| Prompt to board and system diagrams | AI assistant panel (`A`) | The prompt, the messages visible in the panel, and the last generated design |
| GitHub link to architecture | A `github.com/owner/repo` link in the AI prompt | The prompt data above, the repository's file list and up to 28 key files (60,000 characters) |
| Summarize board | AI assistant panel | All board text and a compressed JPEG of the board |
| Tidy up notes | AI assistant panel | The text of free-standing notes and existing group headings |
| Text helper | "AI text" below a selected text box | That text box |
| Explain simply | "While you were away" banner | The listed changes and editor names |

- **Drafts:** results appear on the board as a draft only that person can see. Keep (`Ctrl/Command+Enter`) adds it for everyone as one undoable change; Discard (`Ctrl/Command+Backspace`) removes it. A follow-up such as "add a cache" replaces the kept design, unless somebody edited it since; then the new version is placed below.
- **GitHub links:** only public repositories are read, through GitHub's API; nothing is cloned or run. A `/tree/branch/folder` link focuses on that folder. Follow-ups reuse the repository, which is cached in memory for 10 minutes. GitHub allows 60 API requests an hour per server address without a token (each new repository uses two), so set `GITHUB_TOKEN` in production: a fine-grained token with public repositories, read-only access.
- **Memory:** the assistant remembers exactly the messages shown above the prompt box, at most 10. They live in the browser tab only and are never stored.
- **Limits:** 12 requests a minute per person, plus `AI_DAILY_LIMIT_PER_USER` and `AI_DAILY_LIMIT_TOTAL` per UTC day. Also set a spending limit in the OpenAI dashboard.
- **Models:** `OPENAI_MODEL` handles diagrams, summaries and tidying; `OPENAI_FAST_MODEL` handles text edits and recaps. Leave `OPENAI_REASONING_EFFORT` empty for models without reasoning support. Requests are sent with `store: false`.
- **While you were away:** when someone leaves, `sheet_visits` stores a compact fingerprint of what they last saw. On return it is compared with the current board, if somebody else edited it. The banner works without OpenAI. Tracking starts with a person's first visit after migration `0005`.

New optional element attributes are `fill`, `border`, `fontSize`, `role` and `arrow`. Existing elements do not have them and look the same.
