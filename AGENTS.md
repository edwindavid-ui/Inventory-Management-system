# ISKORA engineering and design rules

These instructions apply to the whole repository. Preserve the existing product, backend contracts, tenant boundaries and brand. Read the relevant code before changing it.

## Product context

ISKORA is a multi-tenant inventory, orders and business operations SaaS. It is an authenticated working application, not a dog-walking marketplace, portfolio or generic marketing landing page. Merchant users need to complete real tasks quickly. A separate buyer/customer storefront and identity flow must only be shown when its backend contract exists; never fake it with merchant contact records.

## Design authority

Use these sources as practical design references, not as permission to copy a demo or override the product brief:

- UI UX Pro Max: https://github.com/nextlevelbuilder/ui-ux-pro-max-skill
- Taste Skill: https://github.com/Leonxlnx/taste-skill
- Hallmark: https://github.com/Nutlope/hallmark
- Impeccable: https://github.com/pbakaus/impeccable
- Emil Kowalski Skills: https://github.com/emilkowalski/skills
- Web Design Guidelines: https://github.com/vercel-labs/agent-skills/tree/main/skills/web-design-guidelines and https://github.com/vercel-labs/web-interface-guidelines
- GSAP: https://github.com/greensock/GSAP
- Transitions.dev: https://github.com/Jakubantalik/transitions.dev
- Anthropic Frontend Design: https://github.com/anthropics/skills/tree/main/skills/frontend-design
- User's design references: https://github.com/edwindavid-ui/Skills and https://github.com/MengTo/Skills

Apply the useful ideas: product-specific art direction; deliberate type, spacing and hierarchy; anti-slop critique; predictable responsive behavior; clear states; touch-first interaction; restrained, purposeful motion; and browser/viewport verification. Do not paste whole third-party skill repositories or run remote scripts as part of a production build. Respect each source's license and attribution requirements.

## ISKORA visual system

- Preserve the chosen navy #182B3A, teal #147D75 and amber #B7791F palette. Neutrals carry most of the interface. Teal is the primary action; amber is reserved for attention, not decoration.
- Use Geist Sans and Geist Mono only where their bundled/licensed font assets are available and verified. Never silently substitute a fashionable generic font.
- Keep the app calm and operational: readable data tables, clear totals, compact but comfortable density, strong hierarchy, ample grouping, no ornamental card stacks, no decorative eyebrow labels, no emoji icons, no fake metrics, no fake testimonials, no invented features.
- Do not redesign working business workflows by deleting controls, changing API payloads, renaming IDs/test hooks, changing routes, or replacing real data with sample data.
- Keep login and registration focused, trustworthy, accessible and uncluttered. Merchant workspace identity and customer-facing identity are separate concepts.

## Interaction and motion

- Three.js is the primary tool for meaningful 3D scenes and spatial visual effects. Keep the stockroom scene active on both mobile and desktop as explicitly requested. Do not disable it merely due to viewport width or OS reduced-motion preference.
- Keep Three.js scenes lightweight: lazy-load, instance repeated geometry, cap device pixel ratio, observe visibility, clean up geometries/materials/renderers, handle WebGL context loss, and provide a readable non-WebGL fallback. Pause only when genuinely off-screen or the page is hidden; resume when visible.
- Use Tailwind utilities for responsive layout and component states where they improve consistency; retain semantic HTML and existing CSS tokens. Do not migrate the whole app to Tailwind in one risky rewrite.
- Use CSS transitions for simple hover/press/focus states; use GSAP only for coordinated timelines that justify its bundle cost. Prefer transform and opacity; never transition all or animate layout dimensions for routine feedback.
- Haptics are progressive enhancement and must be triggered only by a direct user action. Guard unsupported APIs and never make haptics the only feedback.
- Motion must communicate feedback, state, spatial continuity or explanation. Avoid motion on frequently repeated actions if it slows work. Respect reduced-motion for nonessential CSS effects while preserving the user's explicit always-on Three.js mobile requirement.
- All controls must work with keyboard and touch. Touch targets should be at least 44px where practical; never rely on hover.

## SaaS usability and reliability

- Every data view needs distinct loading, empty, partial, error and success states where applicable. An API failure must never be presented as an empty account.
- Keep tenant scope enforced by the API and database. Never infer tenant ownership from client-side IDs or expose another tenant's records.
- Match frontend actions to actual TypeScript Worker API contracts. Do not invent endpoints or use Python/FastAPI as an alternate writer for transactional operations.
- Keep payment status server-verified; client redirects and query parameters are not proof of payment.
- Forms need persistent labels, field-level errors, pending/disabled states and duplicate-submit protection.
- Preserve fast initial rendering on older phones. Lazy-load Three.js and noncritical views; avoid loading large animation packages on every route.

## Required delivery gate

Before merge or deployment:
1. Inspect the changed screens and preserve existing business behavior.
2. Run the frontend TypeScript/Vite production build and all relevant tests.
3. Review mobile widths (320, 375/390, 430px) and desktop (1024, 1440px) for overflow, overlap and broken hierarchy.
4. Check keyboard focus, labels, contrast, touch target sizes, loading/empty/error states and WebGL fallback.
5. Verify the exact GitHub Actions commit and deployment result. Never describe queued/running as passed or a successful build as a successful deployment.
6. Deploy a preview first. Do not merge a failing build or claim visual/browser verification without actually running it.
