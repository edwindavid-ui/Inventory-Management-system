import pytest
from passlib.context import CryptContext

from auth_security import (
    create_access_token,
    create_refresh_token,
    decode_access_token,
    hash_password,
    hash_refresh_token,
    password_needs_rehash,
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
    assert encoded.startswith("pbkdf2_sha256$600000$")
    assert encoded != password
    assert verify_password(password, encoded)
    assert not verify_password("incorrect-password", encoded)
    assert not password_needs_rehash(encoded)


def test_password_hashes_use_independent_random_salts():
    password = "correct-horse-battery-staple-2026"
    assert hash_password(password) != hash_password(password)


def test_legacy_argon2_hash_remains_verifiable_and_is_marked_for_upgrade():
    password = "legacy-correct-horse-battery"
    legacy_hash = CryptContext(schemes=["argon2"]).hash(password)
    assert verify_password(password, legacy_hash)
    assert not verify_password("wrong-password", legacy_hash)
    assert password_needs_rehash(legacy_hash)


def test_legacy_bcrypt_hash_remains_verifiable_and_is_marked_for_upgrade():
    password = "legacy-correct-horse-battery"
    legacy_hash = CryptContext(schemes=["bcrypt"]).hash(password)
    assert verify_password(password, legacy_hash)
    assert not verify_password("wrong-password", legacy_hash)
    assert password_needs_rehash(legacy_hash)


def test_password_verification_rejects_malformed_hashes():
    assert not verify_password("some-long-password", "pbkdf2_sha256$999999999$bad$bad")
    assert not verify_password("some-long-password", "unknown$scheme")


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
