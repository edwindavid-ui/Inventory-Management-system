import os
from threading import Lock

from sqlalchemy import create_engine
from sqlalchemy.engine import URL
from sqlalchemy.orm import declarative_base, sessionmaker
from sqlalchemy.pool import NullPool

try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass

Base = declarative_base()

SessionLocal = sessionmaker(
    autocommit=False,
    autoflush=False,
)

engine = None
_engine_mode = None
_engine_lock = Lock()


def _bind_engine(database_engine, mode: str):
    global engine, _engine_mode
    with _engine_lock:
        if engine is not None:
            if _engine_mode != mode:
                raise RuntimeError("Database engine was already initialized with a different configuration")
            return engine
        engine = database_engine
        _engine_mode = mode
        SessionLocal.configure(bind=engine)
        return engine


def configure_database_url(database_url: str | None = None):
    """Configure the conventional local/container PostgreSQL or SQLite engine."""
    url = database_url or os.getenv("DATABASE_URL")
    if not url:
        raise RuntimeError("DATABASE_URL or a Cloudflare Hyperdrive binding is required")

    options = {
        "pool_pre_ping": True,
        "pool_recycle": 1800,
    }
    if url.startswith(("postgresql://", "postgresql+")):
        options.update({
            "pool_size": int(os.getenv("DB_POOL_SIZE", "5")),
            "max_overflow": int(os.getenv("DB_MAX_OVERFLOW", "10")),
            "pool_timeout": int(os.getenv("DB_POOL_TIMEOUT", "30")),
            "connect_args": {
                "connect_timeout": int(os.getenv("DB_CONNECT_TIMEOUT", "10")),
            },
        })
    return _bind_engine(create_engine(url, **options), "database_url")


def configure_hyperdrive(binding):
    """Bind SQLAlchemy to Cloudflare Hyperdrive using its PostgreSQL credentials.

    Hyperdrive performs upstream connection pooling, so this Worker-side engine
    deliberately uses NullPool and does not retain sockets between requests.
    """
    if binding is None:
        raise RuntimeError("The HYPERDRIVE binding is missing")

    global engine, _engine_mode
    with _engine_lock:
        if engine is not None:
            if _engine_mode != "cloudflare_hyperdrive":
                raise RuntimeError("Database engine was already initialized with a different configuration")
            return engine

        host = str(binding.host)
        port = int(binding.port)
        username = str(binding.user)
        password = str(binding.password)
        database = str(binding.database)

        url = URL.create(
            drivername="postgresql+pg8000",
            username=username,
            password=password,
            host=host,
            port=port,
            database=database,
        )
        engine = create_engine(
            url,
            poolclass=NullPool,
            pool_pre_ping=False,
            connect_args={"ssl_context": None},
        )
        _engine_mode = "cloudflare_hyperdrive"
        SessionLocal.configure(bind=engine)
        return engine


if os.getenv("DATABASE_URL"):
    configure_database_url()
