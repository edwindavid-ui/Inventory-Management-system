"""Feature gate for SaaS subscription billing.

Customer payments for inventory orders remain independent of this feature.
No subscription charge or enforcement may run while the flag is disabled.
"""
import os

from fastapi import HTTPException


def business_billing_enabled() -> bool:
    return os.getenv("BUSINESS_BILLING_ENABLED", "false").strip().lower() in {
        "1", "true", "yes", "on",
    }


def require_business_billing_enabled() -> None:
    if not business_billing_enabled():
        raise HTTPException(
            status_code=503,
            detail="Business subscription billing is currently disabled",
        )
