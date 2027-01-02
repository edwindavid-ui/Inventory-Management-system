# ISKORA private product-image storage (Backblaze B2)

ISKORA uses Backblaze B2's S3-compatible API. The bucket must remain **private**. The Worker signs short-lived, tenant-scoped S3 requests; the browser never receives the B2 application key.

## Account and bucket provisioning

1. Create/verify a Backblaze account and enable B2 Cloud Storage. Account signup does not require a credit card.
2. Choose the EU Central (Amsterdam) data region as the initial latency-oriented choice for a Nigeria-based service. Region selection is permanent for the account, so do not choose casually; Backblaze documents that the region cannot be changed later.
3. Create a **private** bucket named `iskora-product-media` (or another globally unique name if unavailable). Keep Object Lock disabled for this mutable product-image workload.
4. Record the bucket's exact S3 endpoint and region shown by Backblaze.
5. Create a standard application key restricted to this bucket, with **Read and Write** access and the file-name prefix `tenants/`. Do not use the master application key. The app key secret is displayed only once; store it securely.
6. Configure bucket CORS for the exact production Pages origin `https://iskora.pages.dev`. Allow browser `PUT`, `GET`, and `HEAD`; allow the `Content-Type` request header and expose `Content-Length` and `Content-Type` response headers.

## Cloudflare Worker secrets and variables

Set these on both the staging and production API Workers. Keep key values as encrypted secrets:

- `B2_ENDPOINT` — e.g. `https://s3.<region>.backblazeb2.com` (the exact endpoint from the bucket page).
- `B2_REGION` — the region token from that endpoint.
- `B2_BUCKET` — the private bucket name.
- `B2_KEY_ID` — the bucket-scoped application key ID.
- `B2_APPLICATION_KEY` — the matching application key secret.

Never commit credentials, place them in Vite variables, or expose them to the browser.

Example production CORS rule (apply only to the private product-media bucket):

```xml
<CORSConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <CORSRule>
    <AllowedOrigin>https://iskora.pages.dev</AllowedOrigin>
    <AllowedMethod>PUT</AllowedMethod>
    <AllowedMethod>GET</AllowedMethod>
    <AllowedMethod>HEAD</AllowedMethod>
    <AllowedHeader>Content-Type</AllowedHeader>
    <ExposeHeader>Content-Type</ExposeHeader>
    <ExposeHeader>Content-Length</ExposeHeader>
    <MaxAgeSeconds>3600</MaxAgeSeconds>
  </CORSRule>
</CORSConfiguration>
```

## Upload flow

1. An authenticated owner/admin/manager requests a five-minute upload URL for a product.
2. The API checks the product under the authenticated tenant and stores a pending metadata row.
3. The browser uploads directly to B2 using the returned URL and exact `Content-Type` header.
4. The API verifies the stored object's actual content type and byte size before activating it.
5. Reads use five-minute signed GET URLs. Deletes remove tenant metadata and the corresponding B2 object.

Allowed formats: JPEG, PNG and WebP. Maximum size: 5 MiB. SVG and arbitrary remote URL ingestion are deliberately excluded. Product objects use random names under `tenants/<tenant-id>/products/<product-id>/`; never accept object keys from the browser.

## Database migration

Apply Alembic revision `20270102_0007` after the B2 environment is configured. It adds one image per product and enforces tenant isolation with RLS/FORCE RLS. Apply first to staging, verify, then production through the normal migration process.

## Cost guardrails

The first 10 GB of storage is free. Downloads are free up to 3x average monthly stored data; additional egress is currently $0.01/GB unless routed through a qualifying CDN/compute partner. API transaction classes A/B/C are free for pay-as-you-go customers; class D has a free daily allowance then a small charge. Monitor storage and egress monthly and do not make the bucket public. Review current pricing before production launch.
