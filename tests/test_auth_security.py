import pytest

from auth_security import (
    create_access_token,
    create_refresh_token,
    decode_access_token,
    hash_password,
    hash_refresh_token,
    refresh_token_expiry,
    verify_password,
)


def test_access_token_contains_user_and_tenant_claims(monkeypatch):
    monkeypatch.setenv("JWT_SECRET_KEY", "test-secret-that-is-at-least-32-characters-long")
    token = create_access_token(user_id=7, tenant_id=3, role="owner")
    claims = decode_access_token(token)
    assert claims["sub"] == 7
    assert claims["tenant_id"] == 3
    assert claims["role"] == "owner"
    assert claims["type"] == "access"


def test_access_token_rejects_wrong_secret(monkeypatch):
    monkeypatch.setenv("JWT_SECRET_KEY", "test-secret-that-is-at-least-32-characters-long")
    token = create_access_token(user_id=7, tenant_id=3, role="owner")
    monkeypatch.setenv("JWT_SECRET_KEY", "another-secret-that-is-at-least-32-characters")
    with pytest.raises(ValueError):
        decode_access_token(token)


def test_access_token_requires_configured_strong_secret(monkeypatch):
    monkeypatch.delenv("JWT_SECRET_KEY", raising=False)
    with pytest.raises(RuntimeError):
        create_access_token(user_id=1, tenant_id=1, role="owner")


def test_password_hashing_and_verification():
    password = "correct-horse-battery-staple-2026"
    encoded = hash_password(password)
    assert encoded != password
    assert encoded.startswith("$argon2id$")
    assert "m=19456,t=2,p=1" in encoded
    assert verify_password(password, encoded)
    assert not verify_password("incorrect-password", encoded)


def test_password_policy_rejects_short_password():
    with pytest.raises(ValueError):
        hash_password("short")


def test_refresh_tokens_are_random_and_only_hashes_are_persisted():
    first = create_refresh_token()
    second = create_refresh_token()
    assert first != second
    assert len(first) >= 32
    assert hash_refresh_token(first) != first
    assert hash_refresh_token(first) == hash_refresh_token(first)


def test_refresh_hash_rejects_malformed_token():
    with pytest.raises(ValueError):
        hash_refresh_token("short")


def test_refresh_expiry_is_in_the_future():
    from datetime import datetime, timezone
    before = datetime.now(timezone.utc)
    expiry = refresh_token_expiry()
    assert expiry > before
