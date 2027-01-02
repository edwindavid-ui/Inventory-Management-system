# ISKORA account recovery email configuration

The account recovery endpoints are intentionally fail-closed. They do not reveal whether an email address exists. Recovery messages include the active workspace slugs for that identity and a single-use password-reset link.

Configure these on both the production Worker `iskora-api` and staging Worker `inventory-management-api-v2-staging`:

- `RESEND_API_KEY` — encrypted secret from the Resend account.
- `AUTH_EMAIL_FROM` — sender address on a domain verified in Resend, e.g. `ISKORA Security <security@your-verified-domain>`.
- `AUTH_APP_URL` — public application origin (production: `https://iskora.pages.dev`; staging: the selected Pages preview origin).

Do not put the Resend key in frontend/Vite variables, source control, or chat. Resend must show the sender domain as verified before sending. The recovery API returns HTTP 503 when mail delivery is not configured, instead of pretending an email was sent.

Endpoints:
- `POST /auth/recovery/request` with `{ "email": "..." }`.
- `POST /auth/recovery/reset` with `{ "token": "...", "password": "..." }`.

Reset links expire after 30 minutes and are single-use. A successful reset revokes all active refresh sessions for the user across all workspaces. Only a SHA-256 hash of the reset token is stored.
