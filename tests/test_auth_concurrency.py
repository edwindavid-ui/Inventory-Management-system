"""Regression coverage for uniqueness conflicts that occur after pre-checks."""

import pytest
from fastapi import HTTPException
from sqlalchemy.exc import IntegrityError

import auth_api


class _EmptyQuery:
    def filter(self, *args, **kwargs):
        return self

    def first(self):
        # Simulate both pre-flight uniqueness checks seeing no existing row.
        return None


class _RacingRegistrationSession:
    def __init__(self):
        self.rollback_called = False
        self.added = []

    def query(self, *args, **kwargs):
        return _EmptyQuery()

    def add_all(self, objects):
        self.added.extend(objects)

    def flush(self):
        # Another concurrent request wins the unique constraint after the
        # pre-check but before this transaction can persist its rows.
        raise IntegrityError("INSERT", {}, Exception("unique constraint"))

    def rollback(self):
        self.rollback_called = True


def test_registration_maps_concurrent_unique_conflict_to_409(monkeypatch):
    db = _RacingRegistrationSession()
    payload = auth_api.RegisterRequest(
        business_name="Race Test Business",
        business_slug="race-test-business",
        email="race@example.com",
        password="a-long-enough-test-password",
    )

    with pytest.raises(HTTPException) as raised:
        auth_api.register(payload, db=db)

    assert raised.value.status_code == 409
    assert db.rollback_called is True
    assert len(db.added) == 2
