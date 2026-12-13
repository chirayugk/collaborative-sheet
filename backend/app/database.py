from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.orm import DeclarativeBase
from .config import settings


class Base(DeclarativeBase):
    pass


engine = create_async_engine(
    settings.database_url,
    pool_pre_ping=True,
    # Never leave a transaction (and its table locks) open; that would block schema migrations.
    connect_args={"options": "-c idle_in_transaction_session_timeout=60000"},
)
Session = async_sessionmaker(engine, expire_on_commit=False)
