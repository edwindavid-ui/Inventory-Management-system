import os

from sqlalchemy import create_engine
from sqlalchemy.engine import URL
from sqlalchemy.orm import declarative_base, sessionmaker
from sqlalchemy.pool import NullPool

if os.getenv("CLOUDFLARE_WORKERS") != "1":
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


def _bind_engine(database_engine, mode: str):
    global engine, _engine_mode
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
    if engine is not None:
        if _engine_mode != "cloudflare_hyperdrive":
            raise RuntimeError("Database engine was already initialized with a different configuration")
        return engine

    # Worker request initialization runs synchronously before yielding to the
    # ASGI application, so no thread lock is needed in the single-threaded isolate.
    host = str(binding.host)
    port = int(binding.port)
    username = str(binding.user)
    password = str(binding.password)
    database = str(binding.database)

    # Psycopg 3 is an officially supported Hyperdrive Python Worker driver.
    # Unlike pg8000's SCRAM dependency chain (which imports scramp/asn1crypto
    # during authentication and can exhaust the Worker CPU budget), Psycopg
    # keeps SCRAM handling inside its own driver implementation.
    url = URL.create(
        drivername="postgresql+psycopg",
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
        connect_args={"sslmode": "disable"},
    )
    _engine_mode = "cloudflare_hyperdrive"
    SessionLocal.configure(bind=engine)
    return engine


if os.getenv("DATABASE_URL"):
    configure_database_url()
