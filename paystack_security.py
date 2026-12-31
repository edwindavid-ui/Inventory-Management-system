"""Paystack webhook signature verification helpers."""
import hashlib
import hmac
import re
import time

_HEX_SHA512 = re.compile(r"^[0-9a-f]{128}$")
_DIGITS = re.compile(r"^[0-9]+$")
TOLERANCE_SECONDS = 300

def verify_paystack_signature(payload: bytes, signature_header: str, secret: str | list[str] | tuple[str, ...] | None = None, *, now: int | None = None, tolerance_seconds: int = TOLERANCE_SECONDS) -> bool:
    """Validate Paystack-Signature against exact raw bytes and a fresh timestamp."""
    if not secret or not signature_header or not isinstance(payload, bytes):
        return False
    secrets = [secret] if isinstance(secret, str) else list(secret)
    secrets = [candidate for candidate in secrets if candidate]
    if not secrets:
        return False

    timestamp = None
    signatures = []
    for part in signature_header.split(","):
        key, separator, value = part.strip().partition("=")
        if not separator:
            continue
        if key == "t":
            if timestamp is not None or not _DIGITS.fullmatch(value):
                return False
            timestamp = int(value)
        elif key == "v1":
            key_id, separator, signature = value.partition(":")
            if separator and key_id and signature:
                signatures.append(signature)

    if timestamp is None or not signatures:
        return False
    current_time = int(time.time()) if now is None else now
    if abs(current_time - timestamp) > tolerance_seconds:
        return False

    signed_payload = str(timestamp).encode("ascii") + b"." + payload
    for candidate in secrets:
        expected = hmac.new(
            candidate.encode("utf-8"),
            signed_payload,
            hashlib.sha512,
        ).hexdigest()
        if any(
            _HEX_SHA512.fullmatch(sig) is not None and hmac.compare_digest(expected, sig)
            for sig in signatures
        ):
            return True
    return False



def verify_legacy_paystack_signature(payload: bytes, signature_header: str, secret: str | None) -> bool:
    """Validate the deprecated X-Paystack-Signature during signing-secret rollout."""
    if not secret or not signature_header or not isinstance(payload, bytes):
        return False
    if _HEX_SHA512.fullmatch(signature_header) is None:
        return False
    expected = hmac.new(secret.encode("utf-8"), payload, hashlib.sha512).hexdigest()
    return hmac.compare_digest(expected, signature_header)
