"""Registration, login, refresh-token rotation, and logout endpoints."""
from datetime import datetime, timezone
from typing import Literal
import hmac
import os

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, EmailStr, Field
from sqlalchemy.orm import Session
from sqlalchemy import and_
from sqlalchemy.exc import IntegrityError

import models
from auth_security import (
    ACCESS_TOKEN_MINUTES,
    create_access_token,
    create_refresh_token,
    hash_password,
    hash_refresh_token,
    password_needs_rehash,
    refresh_token_expiry,
    verify_password,
)
from database import SessionLocal
from tenant_context import get_current_tenant_id, get_current_user_id, get_current_role

router = APIRouter(prefix="/auth", tags=["authentication"])


def get_auth_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


class RegisterRequest(BaseModel):
    business_name: str = Field(min_length=2, max_length=160)
    business_slug: str = Field(min_length=3, max_length=180, pattern=r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
    email: EmailStr
    password: str = Field(min_length=12, max_length=128)


class LoginRequest(BaseModel):
    email: EmailStr
    password: str = Field(min_length=1, max_length=128)
    business_slug: str = Field(min_length=3, max_length=180)


class RefreshRequest(BaseModel):
    refresh_token: str = Field(min_length=32, max_length=256)


class LogoutRequest(BaseModel):
    refresh_token: str = Field(min_length=32, max_length=256)


class MemberCreateRequest(BaseModel):
    email: EmailStr
    role: Literal["admin", "manager", "staff"] = "staff"
    password: str | None = Field(default=None, min_length=12, max_length=128)


class MemberRoleUpdateRequest(BaseModel):
    role: Literal["admin", "manager", "staff"]


class LegacyClaimRequest(BaseModel):
    claim_secret: str = Field(min_length=32, max_length=256)
    email: EmailStr
    password: str = Field(min_length=12, max_length=128)
    business_name: str = Field(min_length=2, max_length=160)


def _issue_token_pair(db: Session, user: models.UserModel, tenant: models.TenantModel,
                      membership: models.MembershipModel) -> dict:
    raw_refresh = create_refresh_token()
    refresh_hash = hash_refresh_token(raw_refresh)
    expires_at = refresh_token_expiry()
    db.add(models.RefreshTokenSessionModel(
        user_id=user.id,
        tenant_id=tenant.id,
        token_hash=refresh_hash,
        expires_at=expires_at,
    ))
    access_token = create_access_token(
        user_id=user.id,
        tenant_id=tenant.id,
        role=membership.role,
    )
    return {
        "access_token": access_token,
        "token_type": "bearer",
        "expires_in": ACCESS_TOKEN_MINUTES * 60,
        "refresh_token": raw_refresh,
        "refresh_expires_at": expires_at.isoformat(),
        "tenant": {"id": tenant.id, "name": tenant.name, "slug": tenant.slug},
        "user": {"id": user.id, "email": user.email, "role": membership.role},
    }


@router.post("/register", status_code=201)
def register(payload: RegisterRequest, db: Session = Depends(get_auth_db)):
    normalized_email = str(payload.email).strip().lower()
    if db.query(models.UserModel.id).filter(models.UserModel.email == normalized_email).first():
        raise HTTPException(status_code=409, detail="An account with this email already exists")
    if db.query(models.TenantModel.id).filter(models.TenantModel.slug == payload.business_slug).first():
        raise HTTPException(status_code=409, detail="This business URL is already taken")

    try:
        tenant = models.TenantModel(
            name=payload.business_name.strip(),
            slug=payload.business_slug,
            is_active=True,
        )
        user = models.UserModel(
            email=normalized_email,
            password_hash=hash_password(payload.password),
            is_active=True,
        )
        db.add_all([tenant, user])
        db.flush()
        membership = models.MembershipModel(
            user_id=user.id,
            tenant_id=tenant.id,
            role="owner",
            is_active=True,
        )
        db.add(membership)
        db.flush()
        result = _issue_token_pair(db, user, tenant, membership)
        db.commit()
        return result
    except ValueError as exc:
        db.rollback()
        raise HTTPException(status_code=400, detail=str(exc))
    except IntegrityError:
        db.rollback()
        raise HTTPException(status_code=409, detail="An account or business with these details already exists")
    except Exception:
        db.rollback()
        raise


@router.post("/login")
def login(payload: LoginRequest, db: Session = Depends(get_auth_db)):
    email = str(payload.email).strip().lower()
    # Resolve the account, business and active membership in one indexed SQL
    # round trip. The outer join preserves the existing distinction between
    # invalid credentials (401) and a valid account without business access (403).
    user, tenant, membership = db.query(
        models.UserModel,
        models.TenantModel,
        models.MembershipModel,
    ).select_from(models.UserModel).join(
        models.TenantModel,
        models.TenantModel.slug == payload.business_slug,
    ).outerjoin(
        models.MembershipModel,
        and_(
            models.MembershipModel.user_id == models.UserModel.id,
            models.MembershipModel.tenant_id == models.TenantModel.id,
            models.MembershipModel.is_active.is_(True),
        ),
    ).filter(
        models.UserModel.email == email,
    ).first() or (None, None, None)

    if user is None or tenant is None or not user.is_active or not tenant.is_active:
        raise HTTPException(status_code=401, detail="Invalid email, password, or business")
    if not verify_password(payload.password, user.password_hash):
        raise HTTPException(status_code=401, detail="Invalid email, password, or business")

    # Upgrade a verified legacy Argon2/bcrypt hash in the same transaction as
    # refresh-session creation. Existing credentials remain valid; subsequent
    # logins use the Worker-compatible current hash format.
    if password_needs_rehash(user.password_hash):
        user.password_hash = hash_password(payload.password)

    if membership is None:
        raise HTTPException(status_code=403, detail="You do not have access to this business")

    result = _issue_token_pair(db, user, tenant, membership)
    db.commit()
    return result


@router.post("/refresh")
def refresh(payload: RefreshRequest, db: Session = Depends(get_auth_db)):
    old_hash = hash_refresh_token(payload.refresh_token)
    session = db.query(models.RefreshTokenSessionModel).filter(
        models.RefreshTokenSessionModel.token_hash == old_hash
    ).with_for_update().first()

    if session is None:
        raise HTTPException(status_code=401, detail="Invalid refresh token")

    if session.revoked_at is not None:
        # Only a token revoked by rotation has a replacement hash. Logout,
        # expiry, or administrative revocation must not let a replayed token
        # revoke the user's other active sessions (a trivial denial of service).
        if session.replaced_by_hash is None:
            raise HTTPException(status_code=401, detail="Refresh token is revoked")

        # A rotated token being presented again indicates possible token theft.
        db.query(models.RefreshTokenSessionModel).filter(
            models.RefreshTokenSessionModel.user_id == session.user_id,
            models.RefreshTokenSessionModel.tenant_id == session.tenant_id,
            models.RefreshTokenSessionModel.revoked_at.is_(None),
        ).update(
            {models.RefreshTokenSessionModel.revoked_at: datetime.now(timezone.utc)},
            synchronize_session=False,
        )
        db.commit()
        raise HTTPException(status_code=401, detail="Refresh token reuse detected; sessions revoked")

    now = datetime.now(timezone.utc)
    expiry = session.expires_at
    if expiry.tzinfo is None:
        expiry = expiry.replace(tzinfo=timezone.utc)
    if expiry <= now:
        session.revoked_at = now
        db.commit()
        raise HTTPException(status_code=401, detail="Refresh token has expired")

    membership = db.query(models.MembershipModel).filter(
        models.MembershipModel.user_id == session.user_id,
        models.MembershipModel.tenant_id == session.tenant_id,
        models.MembershipModel.is_active.is_(True),
    ).first()
    user = db.query(models.UserModel).filter(
        models.UserModel.id == session.user_id,
        models.UserModel.is_active.is_(True),
    ).first()
    tenant = db.query(models.TenantModel).filter(
        models.TenantModel.id == session.tenant_id,
        models.TenantModel.is_active.is_(True),
    ).first()
    if membership is None or user is None or tenant is None:
        session.revoked_at = now
        db.commit()
        raise HTTPException(status_code=401, detail="Account or business access is no longer active")

    raw_new = create_refresh_token()
    new_hash = hash_refresh_token(raw_new)
    new_expiry = refresh_token_expiry()
    session.revoked_at = now
    session.replaced_by_hash = new_hash
    db.add(models.RefreshTokenSessionModel(
        user_id=user.id,
        tenant_id=tenant.id,
        token_hash=new_hash,
        expires_at=new_expiry,
    ))
    access = create_access_token(user_id=user.id, tenant_id=tenant.id, role=membership.role)
    db.commit()
    return {
        "access_token": access,
        "token_type": "bearer",
        "expires_in": ACCESS_TOKEN_MINUTES * 60,
        "refresh_token": raw_new,
        "refresh_expires_at": new_expiry.isoformat(),
    }


@router.post("/logout")
def logout(payload: LogoutRequest, db: Session = Depends(get_auth_db)):
    tenant_id = get_current_tenant_id()
    user_id = get_current_user_id()
    if tenant_id is None or user_id is None:
        raise HTTPException(status_code=401, detail="Authentication required")

    token_hash = hash_refresh_token(payload.refresh_token)
    session = db.query(models.RefreshTokenSessionModel).filter(
        models.RefreshTokenSessionModel.token_hash == token_hash,
        models.RefreshTokenSessionModel.user_id == user_id,
        models.RefreshTokenSessionModel.tenant_id == tenant_id,
        models.RefreshTokenSessionModel.revoked_at.is_(None),
    ).with_for_update().first()
    if session is not None:
        session.revoked_at = datetime.now(timezone.utc)
        db.commit()
    return {"message": "Session revoked"}


@router.post("/claim-legacy")
def claim_legacy_business(payload: LegacyClaimRequest, db: Session = Depends(get_auth_db)):
    configured_secret = os.getenv("LEGACY_TENANT_CLAIM_SECRET")
    if not configured_secret or len(configured_secret) < 32:
        raise HTTPException(status_code=503, detail="Legacy business claiming is not configured")
    if not hmac.compare_digest(payload.claim_secret, configured_secret):
        raise HTTPException(status_code=403, detail="Invalid claim secret")

    tenant = db.query(models.TenantModel).filter(
        models.TenantModel.slug == "legacy-business",
        models.TenantModel.is_active.is_(True),
    ).with_for_update().first()
    if tenant is None:
        raise HTTPException(status_code=404, detail="Legacy business was not found")

    existing_owner = db.query(models.MembershipModel.id).filter(
        models.MembershipModel.tenant_id == tenant.id,
        models.MembershipModel.role == "owner",
        models.MembershipModel.is_active.is_(True),
    ).first()
    if existing_owner:
        raise HTTPException(status_code=409, detail="Legacy business already has an owner")

    email = str(payload.email).strip().lower()
    user = db.query(models.UserModel).filter(models.UserModel.email == email).first()
    if user is not None:
        raise HTTPException(status_code=409, detail="An account with this email already exists")

    try:
        user = models.UserModel(
            email=email,
            password_hash=hash_password(payload.password),
            is_active=True,
        )
        tenant.name = payload.business_name.strip()
        db.add(user)
        db.flush()
        membership = models.MembershipModel(
            user_id=user.id,
            tenant_id=tenant.id,
            role="owner",
            is_active=True,
        )
        db.add(membership)
        db.flush()
        result = _issue_token_pair(db, user, tenant, membership)
        db.commit()
        return result
    except ValueError as exc:
        db.rollback()
        raise HTTPException(status_code=400, detail=str(exc))
    except IntegrityError:
        db.rollback()
        raise HTTPException(status_code=409, detail="An account or business membership with these details already exists")
    except Exception:
        db.rollback()
        raise


def _require_member_admin() -> tuple[int, int, str]:
    tenant_id = get_current_tenant_id()
    user_id = get_current_user_id()
    role = get_current_role()
    if tenant_id is None or user_id is None:
        raise HTTPException(status_code=401, detail="Authentication required")
    if role not in {"owner", "admin"}:
        raise HTTPException(status_code=403, detail="Only business owners and admins can manage members")
    return tenant_id, user_id, role


@router.get("/members")
def list_business_members(db: Session = Depends(get_auth_db)):
    tenant_id, _, _ = _require_member_admin()
    rows = db.query(models.MembershipModel, models.UserModel.email).join(
        models.UserModel,
        models.UserModel.id == models.MembershipModel.user_id,
    ).filter(
        models.MembershipModel.tenant_id == tenant_id,
    ).order_by(models.MembershipModel.created_at.asc()).all()
    return [
        {
            "membership_id": membership.id,
            "user_id": membership.user_id,
            "email": email,
            "role": membership.role,
            "is_active": membership.is_active,
            "created_at": membership.created_at.isoformat() if membership.created_at else None,
        }
        for membership, email in rows
    ]


@router.post("/members", status_code=201)
def add_business_member(payload: MemberCreateRequest, db: Session = Depends(get_auth_db)):
    tenant_id, _, actor_role = _require_member_admin()
    if actor_role == "admin" and payload.role == "admin":
        raise HTTPException(status_code=403, detail="Only the business owner can appoint another admin")

    email = str(payload.email).strip().lower()
    try:
        user = db.query(models.UserModel).filter(models.UserModel.email == email).first()
        if user is None:
            if not payload.password:
                raise HTTPException(status_code=400, detail="A password is required when creating a new user")
            user = models.UserModel(
                email=email,
                password_hash=hash_password(payload.password),
                is_active=True,
            )
            db.add(user)
            db.flush()
        elif payload.password is not None:
            raise HTTPException(status_code=409, detail="This email already has an account; omit the password to add its membership")

        existing = db.query(models.MembershipModel.id).filter(
            models.MembershipModel.user_id == user.id,
            models.MembershipModel.tenant_id == tenant_id,
        ).first()
        if existing:
            raise HTTPException(status_code=409, detail="This user is already a member of the business")

        membership = models.MembershipModel(
            user_id=user.id,
            tenant_id=tenant_id,
            role=payload.role,
            is_active=True,
        )
        db.add(membership)
        db.commit()
        db.refresh(membership)
        return {
            "membership_id": membership.id,
            "user_id": user.id,
            "email": user.email,
            "role": membership.role,
            "is_active": membership.is_active,
        }
    except IntegrityError:
        db.rollback()
        raise HTTPException(status_code=409, detail="The account or business membership was created by another request; refresh and retry")
    except Exception:
        db.rollback()
        raise


@router.patch("/members/{membership_id}")
def change_business_member_role(
    membership_id: int,
    payload: MemberRoleUpdateRequest,
    db: Session = Depends(get_auth_db),
):
    tenant_id, _, actor_role = _require_member_admin()
    membership = db.query(models.MembershipModel).filter(
        models.MembershipModel.id == membership_id,
        models.MembershipModel.tenant_id == tenant_id,
    ).with_for_update().first()
    if membership is None:
        raise HTTPException(status_code=404, detail="Business membership not found")
    if membership.role == "owner":
        raise HTTPException(status_code=400, detail="The owner role cannot be changed through this endpoint")
    if actor_role == "admin" and (membership.role == "admin" or payload.role == "admin"):
        raise HTTPException(status_code=403, detail="Only the business owner can manage admin roles")

    membership.role = payload.role
    db.query(models.RefreshTokenSessionModel).filter(
        models.RefreshTokenSessionModel.user_id == membership.user_id,
        models.RefreshTokenSessionModel.tenant_id == tenant_id,
        models.RefreshTokenSessionModel.revoked_at.is_(None),
    ).update(
        {models.RefreshTokenSessionModel.revoked_at: datetime.now(timezone.utc)},
        synchronize_session=False,
    )
    db.commit()
    db.refresh(membership)
    return {"membership_id": membership.id, "role": membership.role}


@router.delete("/members/{membership_id}")
def deactivate_business_member(membership_id: int, db: Session = Depends(get_auth_db)):
    tenant_id, actor_id, actor_role = _require_member_admin()
    membership = db.query(models.MembershipModel).filter(
        models.MembershipModel.id == membership_id,
        models.MembershipModel.tenant_id == tenant_id,
    ).with_for_update().first()
    if membership is None:
        raise HTTPException(status_code=404, detail="Business membership not found")
    if membership.role == "owner" or membership.user_id == actor_id:
        raise HTTPException(status_code=400, detail="The owner cannot deactivate their own membership")
    if actor_role == "admin" and membership.role == "admin":
        raise HTTPException(status_code=403, detail="Only the business owner can deactivate an admin")

    membership.is_active = False
    db.query(models.RefreshTokenSessionModel).filter(
        models.RefreshTokenSessionModel.user_id == membership.user_id,
        models.RefreshTokenSessionModel.tenant_id == tenant_id,
        models.RefreshTokenSessionModel.revoked_at.is_(None),
    ).update(
        {models.RefreshTokenSessionModel.revoked_at: datetime.now(timezone.utc)},
        synchronize_session=False,
    )
    db.commit()
    return {"message": "Business membership deactivated; refresh sessions revoked"}
