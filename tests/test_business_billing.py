import pytest
from fastapi import HTTPException

from business_billing import business_billing_enabled, require_business_billing_enabled


def test_business_billing_is_disabled_by_default(monkeypatch):
    monkeypatch.delenv("BUSINESS_BILLING_ENABLED", raising=False)
    assert business_billing_enabled() is False
    with pytest.raises(HTTPException) as exc:
        require_business_billing_enabled()
    assert exc.value.status_code == 503


def test_business_billing_requires_explicit_enablement(monkeypatch):
    monkeypatch.setenv("BUSINESS_BILLING_ENABLED", "true")
    assert business_billing_enabled() is True
    require_business_billing_enabled()
