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


class _MemberRaceSession:
    def __init__(self):
        self.rollback_called = False
        self.added = []
        self.commit_called = False

    def query(self, *args, **kwargs):
        return _EmptyQuery()

    def add(self, obj):
        self.added.append(obj)
        if isinstance(obj, auth_api.models.UserModel):
            obj.id = 71

    def flush(self):
        # First flush persists the new user; membership uniqueness is lost
        # to a concurrent request at commit time.
        return None

    def commit(self):
        self.commit_called = True
        raise IntegrityError("INSERT", {}, Exception("unique membership"))

    def refresh(self, obj):
        return None

    def rollback(self):
        self.rollback_called = True


def test_member_creation_maps_concurrent_membership_conflict_to_409(monkeypatch):
    db = _MemberRaceSession()
    monkeypatch.setattr(auth_api, "_require_member_admin", lambda: (9, 4, "owner"))
    monkeypatch.setattr(auth_api, "hash_password", lambda password: "test-hash")
    payload = auth_api.MemberCreateRequest(
        email="new-member@example.com",
        role="staff",
        password="a-long-enough-member-password",
    )

    with pytest.raises(HTTPException) as raised:
        auth_api.add_business_member(payload, db=db)

    assert raised.value.status_code == 409
    assert db.commit_called is True
    assert db.rollback_called is True
