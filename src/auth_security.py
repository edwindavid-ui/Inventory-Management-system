"""Password and token primitives for the multi-tenant API.

Refresh tokens are opaque random secrets: persist only their SHA-256 hashes.
Access tokens are short-lived JWTs and must be paired with tenant membership
authorization in the request dependency before accessing business data.
"""
from __future__ import annotations

import hashlib
import os
import secrets
from datetime import datetime, timedelta, timezone
from typing import Any

from jose import JWTError, jwt
_password_context = None
ALGORITHM = "HS256"
ACCESS_TOKEN_MINUTES = int(os.getenv("ACCESS_TOKEN_MINUTES", "15"))
REFRESH_TOKEN_DAYS = int(os.getenv("REFRESH_TOKEN_DAYS", "30"))


def _jwt_secret() -> str:
    secret = os.getenv("JWT_SECRET_KEY")
    if not secret or len(secret) < 32:
        raise RuntimeError("JWT_SECRET_KEY must be configured with at least 32 characters")
    return secret


def _get_password_context():
    """Load Passlib only inside a request, after Workers entropy is available."""
    global _password_context
    if _password_context is None:
        from passlib.context import CryptContext

        _password_context = CryptContext(
            schemes=["argon2", "bcrypt"],
            deprecated="auto",
            # Argon2id's OWASP baseline (19 MiB, t=2, p=1) keeps password
            # verification memory-bounded on Cloudflare's 128 MiB isolates.
            # Existing hashes retain their encoded parameters and still verify.
            argon2__memory_cost=19456,
            argon2__time_cost=2,
            argon2__parallelism=1,
        )
    return _password_context


def hash_password(password: str) -> str:
    if len(password) < 12:
        raise ValueError("Password must contain at least 12 characters")
    return _get_password_context().hash(password)


def verify_password(password: str, password_hash: str) -> bool:
    try:
        return _get_password_context().verify(password, password_hash)
    except (ValueError, TypeError):
        return False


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
