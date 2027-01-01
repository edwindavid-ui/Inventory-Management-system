"""Password and token primitives for the multi-tenant API.

New passwords use PBKDF2-HMAC-SHA-256 with a per-password random salt and
600,000 iterations. This is a widely supported, FIPS-standardized password
KDF that avoids native Argon2 backend/runtime stalls in constrained Workers.

Legacy Passlib Argon2 and bcrypt hashes remain verifiable. A successful legacy
login is transparently upgraded to the current PBKDF2 format.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import os
import secrets
from datetime import datetime, timedelta, timezone
from typing import Any

from jose import JWTError, jwt

ALGORITHM = "HS256"
ACCESS_TOKEN_MINUTES = int(os.getenv("ACCESS_TOKEN_MINUTES", "15"))
REFRESH_TOKEN_DAYS = int(os.getenv("REFRESH_TOKEN_DAYS", "30"))
_PASSWORD_SCHEME = "pbkdf2_sha256"
_PASSWORD_ITERATIONS = 600_000
_PASSWORD_SALT_BYTES = 16
_PASSWORD_DERIVED_BYTES = 32
_legacy_password_context = None


def _jwt_secret() -> str:
    secret = os.getenv("JWT_SECRET_KEY")
    if not secret or len(secret) < 32:
        raise RuntimeError("JWT_SECRET_KEY must be configured with at least 32 characters")
    return secret


def _b64encode(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).decode("ascii").rstrip("=")


def _b64decode(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def _get_legacy_password_context():
    """Load Passlib only when verifying an existing Argon2/bcrypt hash."""
    global _legacy_password_context
    if _legacy_password_context is None:
        from passlib.context import CryptContext

        _legacy_password_context = CryptContext(
            schemes=["argon2", "bcrypt"],
            deprecated="auto",
        )
    return _legacy_password_context


def hash_password(password: str) -> str:
    if len(password) < 12:
        raise ValueError("Password must contain at least 12 characters")
    salt = secrets.token_bytes(_PASSWORD_SALT_BYTES)
    digest = hashlib.pbkdf2_hmac(
        "sha256",
        password.encode("utf-8"),
        salt,
        _PASSWORD_ITERATIONS,
        dklen=_PASSWORD_DERIVED_BYTES,
    )
    return "$".join((
        _PASSWORD_SCHEME,
        str(_PASSWORD_ITERATIONS),
        _b64encode(salt),
        _b64encode(digest),
    ))


def verify_password(password: str, password_hash: str) -> bool:
    if not isinstance(password, str) or not isinstance(password_hash, str):
        return False

    if password_hash.startswith(_PASSWORD_SCHEME + "$"):
        try:
            scheme, iterations_text, salt_text, digest_text = password_hash.split("$", 3)
            if scheme != _PASSWORD_SCHEME:
                return False
            iterations = int(iterations_text)
            # Reject malformed or attacker-controlled work factors before KDF.
            if not 100_000 <= iterations <= 2_000_000:
                return False
            salt = _b64decode(salt_text)
            expected = _b64decode(digest_text)
            if len(salt) != _PASSWORD_SALT_BYTES or len(expected) != _PASSWORD_DERIVED_BYTES:
                return False
            actual = hashlib.pbkdf2_hmac(
                "sha256",
                password.encode("utf-8"),
                salt,
                iterations,
                dklen=_PASSWORD_DERIVED_BYTES,
            )
            return hmac.compare_digest(actual, expected)
        except (ValueError, TypeError, OverflowError):
            return False

    # Backward compatibility: existing Argon2 and bcrypt hashes are still
    # accepted. login() upgrades them after successful verification.
    if password_hash.startswith(("$argon2", "$2a$", "$2b$", "$2y$")):
        try:
            return _get_legacy_password_context().verify(password, password_hash)
        except Exception:
            # Missing optional legacy backends and malformed hashes must fail
            # closed rather than turn an invalid credential into HTTP 500.
            return False
    return False


def password_needs_rehash(password_hash: str) -> bool:
    return not isinstance(password_hash, str) or not password_hash.startswith(
        _PASSWORD_SCHEME + "$"
    )


def create_access_token(*, user_id: int, tenant_id: int, role: str,
                        expires_delta: timedelta | None = None,
                        now: datetime | None = None) -> str:
    issued_at = now or datetime.now(timezone.utc)
    expires_at = issued_at + (expires_delta or timedelta(minutes=ACCESS_TOKEN_MINUTES))
    claims: dict[str, Any] = {
        "sub": str(user_id),
        "tenant_id": tenant_id,
        "role": role,
        "type": "access",
        "iat": issued_at,
        "exp": expires_at,
        "jti": secrets.token_urlsafe(16),
    }
    return jwt.encode(claims, _jwt_secret(), algorithm=ALGORITHM)


def decode_access_token(token: str) -> dict[str, Any]:
    try:
        claims = jwt.decode(token, _jwt_secret(), algorithms=[ALGORITHM])
    except JWTError as exc:
        raise ValueError("Invalid or expired access token") from exc
    if claims.get("type") != "access":
        raise ValueError("Token is not an access token")
    try:
        claims["sub"] = int(claims["sub"])
        claims["tenant_id"] = int(claims["tenant_id"])
    except (KeyError, TypeError, ValueError) as exc:
        raise ValueError("Access token is missing required identity claims") from exc
    if claims.get("role") not in {"owner", "admin", "manager", "staff"}:
        raise ValueError("Access token contains an invalid role")
    return claims


def create_refresh_token() -> str:
    return secrets.token_urlsafe(48)


def hash_refresh_token(token: str) -> str:
    if not token or len(token) < 32:
        raise ValueError("Refresh token is malformed")
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def refresh_token_expiry(*, now: datetime | None = None) -> datetime:
    return (now or datetime.now(timezone.utc)) + timedelta(days=REFRESH_TOKEN_DAYS)
