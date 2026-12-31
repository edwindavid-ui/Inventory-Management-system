import hashlib
import hmac
from paystack_security import verify_paystack_signature, verify_legacy_paystack_signature

def make_header(payload, secret, timestamp, key_id="whk_test"):
    message = str(timestamp).encode("ascii") + b"." + payload
    digest = hmac.new(secret.encode(), message, hashlib.sha512).hexdigest()
    return f"t={timestamp},v1={key_id}:{digest}"

def test_accepts_valid_signature():
    body = b'{"event":"charge.success","data":{"amount":10000}}'
    secret = "whsec_test_secret"
    header = make_header(body, secret, 1800000000)
    assert verify_paystack_signature(body, header, secret, now=1800000000)

def test_accepts_valid_signature_during_key_rotation():
    body = b'{"event":"charge.success"}'
    secret = "whsec_active"
    valid = make_header(body, secret, 1800000000).split(",", 1)[1]
    header = "t=1800000000,v1=whk_old:" + ("0" * 128) + "," + valid
    assert verify_paystack_signature(body, header, secret, now=1800000000)

def test_rejects_modified_body():
    body = b'{"event":"charge.success"}'
    secret = "whsec_test_secret"
    assert not verify_paystack_signature(body + b" ", make_header(body, secret, 1800000000), secret, now=1800000000)

def test_rejects_stale_timestamp():
    body = b"{}"
    secret = "whsec_test_secret"
    assert not verify_paystack_signature(body, make_header(body, secret, 1800000000), secret, now=1800000301)

def test_rejects_malformed_or_missing_configuration():
    assert not verify_paystack_signature(b"{}", "", "secret", now=100)
    assert not verify_paystack_signature(b"{}", "t=100,v1=whk:x", None, now=100)
    assert not verify_paystack_signature(b"{}", "t=bad,v1=whk:" + ("0" * 128), "secret", now=100)



def test_legacy_x_paystack_signature_is_verified_during_migration():
    payload = b'{"event":"charge.success","data":{"amount":100}}'
    secret = "sk_test_legacy_secret"
    signature = hmac.new(secret.encode(), payload, hashlib.sha512).hexdigest()
    assert verify_legacy_paystack_signature(payload, signature, secret)
    assert not verify_legacy_paystack_signature(payload + b" ", signature, secret)
    assert not verify_legacy_paystack_signature(payload, "not-a-signature", secret)
    assert not verify_legacy_paystack_signature(payload, signature, None)



def test_accepts_old_and_new_signing_secrets_during_rotation():
    body = b'{"event":"charge.success"}'
    old_secret = "whsec_previous"
    new_secret = "whsec_current"
    timestamp = 1800000000
    old_signature = make_header(body, old_secret, timestamp).split(",", 1)[1]
    new_signature = make_header(body, new_secret, timestamp).split(",", 1)[1]
    header = f"t={timestamp},{old_signature},{new_signature}"
    assert verify_paystack_signature(
        body, header, [new_secret, old_secret], now=timestamp
    )
