import os
import json
import time
import hmac
import hashlib
import httpx

from dotenv import load_dotenv

load_dotenv()

secret = os.getenv("PAYSTACK_WEBHOOK_SECRET")

if not secret:
    print("Webhook signing secret was not loaded.")
    raise SystemExit(1)

event = {
    "event": "charge.failed",
    "data": {
        "reference": "LOCAL-SIGNATURE-TEST"
    }
}

body = json.dumps(event, separators=(",", ":")).encode("utf-8")

timestamp = str(int(time.time()))

signed_payload = timestamp.encode() + b"." + body

signature = hmac.new(
    secret.encode("utf-8"),
    signed_payload,
    hashlib.sha512
).hexdigest()


headers = {
    "Content-Type": "application/json",
    "Paystack-Signature": f"t={timestamp},v1=whk_localtest:{signature}"
}

try:
    response = httpx.post(
        "http://127.0.0.1:8000/payments/webhook",
        content=body,
        headers=headers,
        timeout=15
    )

    print("HTTP Status:", response.status_code)
    print("Response:", response.text)

except httpx.RequestError as error:
    print("Connection error:", error)