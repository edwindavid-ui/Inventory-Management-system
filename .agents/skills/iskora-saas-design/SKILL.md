---
name: iskora-saas-design
description: Product-specific design and frontend implementation rules for the ISKORA multi-tenant SaaS workspace. Use for any ISKORA screen, component, interaction, responsive layout, animation, or visual review.
---

# ISKORA SaaS Design Skill

Use this skill alongside the repository-root AGENTS.md. It consolidates the relevant methods from UI UX Pro Max, Taste Skill, Hallmark, Impeccable, Unslop, Emil Kowalski's design-engineering skills, Vercel Web Design Guidelines, GSAP and Transitions.dev, while keeping ISKORA's existing product contracts and chosen brand authoritative.

## 1. Start with the real task

Inspect the current page, component tree, CSS tokens, API methods, data types and user journey before editing. Classify the screen as merchant workspace, authentication, customer-facing storefront, or public marketing. Do not use landing-page composition rules on a working dashboard. Start dashboards inside the user's task, not with a decorative hero.

Write down: user role, job-to-be-done, primary action, supporting information, data source, loading/empty/error states and mobile behavior. Preserve every existing route, handler, field name, ID, test hook and API contract unless the task explicitly requires a backend change.

## 2. Art direction and anti-slop

Commit to a specific ISKORA direction: precise operational instrument, calm editorial hierarchy, navy structure, teal action, amber attention, neutral working surfaces. Put visual richness into one meaningful product object or data visualization; keep navigation and controls quiet.

Avoid generic gradient blobs, excessive glass cards, card-within-card nesting, repeated badge/chip decoration, fake charts, fabricated customer proof, decorative status dots, emoji icons, arbitrary uppercase micro-labels, and random font changes. Every visible element must explain data, action, state or hierarchy.

## 3. Layout and typography

Use existing Geist font files only after verifying the actual local asset and license. Use tabular numerals for money, quantities and dates. Keep body copy comfortably readable, align labels and values consistently, and use a stable spacing scale. Tables should be dense enough for real operations but retain row separation and responsive access on phones.

On mobile, preserve the full task and all 3D scene motion. Reflow toolbars and forms; do not simply shrink desktop tables until they become unusable. Avoid horizontal page overflow and keep primary controls reachable.

## 4. Motion and 3D

Choose motion by purpose: feedback, state indication, spatial continuity or explanation. Use CSS for simple state changes; use GSAP only for multi-step choreographed sequences that justify the added dependency. Use Three.js for actual spatial objects and effects, not as a substitute for ordinary interface layout.

For the existing inventory scene, retain lazy loading, instanced geometry, capped pixel ratio, resize/visibility observers, cleanup and context-loss handling. Keep animation running on mobile. Use direct interaction for optional haptic feedback and always retain visual feedback. Do not animate data the user is reading, layout dimensions, or every control on every interaction.

## 5. SaaS states and accessibility

Every server-backed view distinguishes loading, empty, failed, and partial data. Show actionable recovery for errors. Use semantic buttons/links, visible focus, persistent labels, field-level validation, keyboard operation, and practical 44px touch targets. Keep contrast sufficient and do not rely on color alone for status.

Do not let visual polish weaken tenant isolation, authentication, payment verification, or backend authority. The browser never declares a payment successful; only the verified server response does.

## 6. Review before delivery

Critique the largest usability issue first. Check the actual rendered screen at phone and desktop widths when a browser is available. Verify the main action, keyboard flow, form errors, responsive navigation, no horizontal overflow, and WebGL fallback. Run TypeScript and production build plus relevant tests. Report exactly what was and was not verified.
