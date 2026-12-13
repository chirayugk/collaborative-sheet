"""Run Alembic migrations without hanging the deploy on a blocked lock.

Schema changes such as ALTER TABLE need an ACCESS EXCLUSIVE lock. If another
session (a previous instance, a DB console, a stale "idle in transaction"
connection) holds a lock on the table, a plain `alembic upgrade head` waits
forever and the web server never binds its port. Here every migration runs
with a lock_timeout; on timeout we log the blockers, terminate sessions that
are stuck idle in a transaction, and retry a bounded number of times.
"""
import logging
import sys
import time

from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, pool, text

from app.config import settings

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s migrate %(message)s")
log = logging.getLogger("migrate")

ATTEMPTS = 6
STALE_IDLE_SECONDS = 30
BLOCKERS = text(
    """
    SELECT pid, usename, application_name, client_addr::text, state,
           now() - xact_start AS xact_age, left(query, 200) AS query
    FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid()
      AND xact_start IS NOT NULL
    ORDER BY xact_start
    """
)
TERMINATE_STALE = text(
    """
    SELECT pid, pg_terminate_backend(pid)
    FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid()
      AND state IN ('idle in transaction', 'idle in transaction (aborted)')
      AND now() - state_change > make_interval(secs => :seconds)
    """
)


def is_lock_timeout(exc: BaseException) -> bool:
    while exc is not None:
        if "lock timeout" in str(exc).lower() or getattr(exc, "sqlstate", None) == "55P03":
            return True
        exc = exc.__cause__ or exc.__context__
    return False


def clear_blockers():
    engine = create_engine(settings.database_url, poolclass=pool.NullPool)
    try:
        with engine.connect() as connection:
            for row in connection.execute(BLOCKERS):
                log.warning("Open transaction: %s", dict(row._mapping))
            killed = connection.execute(TERMINATE_STALE, {"seconds": STALE_IDLE_SECONDS}).all()
            connection.commit()
            for pid, _ in killed:
                log.warning("Terminated stale idle-in-transaction session pid=%s", pid)
    finally:
        engine.dispose()


def main() -> int:
    config = Config("alembic.ini")
    for attempt in range(1, ATTEMPTS + 1):
        try:
            command.upgrade(config, "head")
            log.info("Database schema is up to date")
            return 0
        except Exception as exc:
            if not is_lock_timeout(exc) or attempt == ATTEMPTS:
                log.exception("Migration failed (attempt %s/%s)", attempt, ATTEMPTS)
                return 1
            log.warning("Migration blocked by another session's lock (attempt %s/%s); inspecting blockers", attempt, ATTEMPTS)
            clear_blockers()
            time.sleep(min(2 * attempt, 10))
    return 1


if __name__ == "__main__":
    sys.exit(main())
