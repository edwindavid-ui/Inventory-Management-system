"""Apply versioned database migrations.

This compatibility entry point intentionally uses Alembic rather than
Base.metadata.create_all(), which cannot safely alter existing production
tables or backfill tenant ownership.
"""
from alembic import command
from alembic.config import Config


def main() -> None:
    config = Config("alembic.ini")
    command.upgrade(config, "head")
    print("Database migrations applied successfully.")


if __name__ == "__main__":
    main()
