# ISKORA production deployment

This file records the production hosting configuration for the frontend.

- Cloudflare Pages project: `iskora`
- Production branch: `feature/frontend-foundation`
- Build root: `frontend`
- Build command: `npm run build`
- Build output: `dist`
- Production API: `https://iskora-api.princendukaihe799.workers.dev`

Production deployment is gated by the frontend build and the Cloudflare Pages production-branch deployment setting. Preview deployments remain disabled for this project.
