# ISKORA product design system

ISKORA is a multi-tenant inventory and business-operations SaaS. The interface is a working instrument for merchants, not a generic landing page. Its design must make inventory, customers, orders, payments and business performance understandable and actionable with minimal friction.

## Brand and visual direction

- Navy `#182B3A`: structure, primary text and high-confidence surfaces.
- Teal `#147D75`: primary action and positive state.
- Amber `#B7791F`: attention and exception, used sparingly.
- White and cool neutral surfaces carry the working interface.
- Geist Sans and Geist Mono are the intended typefaces, loaded from the user's Skills repository assets with the repository's OFL attribution. If those assets fail to load, fall back to system sans/mono; do not introduce an unrelated display font.
- Use tabular numerals for money, quantities and dates. Keep labels readable and plain; avoid decorative uppercase microcopy, badges, emoji, fake data and ornamental cards.

## Design method and source skills

The implementation adopts and adapts these methods for an authenticated SaaS product:

| Source | Applied method in ISKORA |
| --- | --- |
| [UI UX Pro Max](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill) | Product-type-aware UX, responsive layout, accessibility, chart and data clarity |
| [Taste Skill](https://github.com/Leonxlnx/taste-skill) | Specific art direction, strong first-screen hierarchy, dashboard starts inside the task, phone-first critique |
| [Hallmark](https://github.com/Nutlope/hallmark) | Tokenized color/type, restrained copy, no invented proof, visible focus, anti-slop checks |
| [Impeccable](https://github.com/pbakaus/impeccable) | Intentional visual vocabulary, spacing, contrast and design critique |
| [Unslop](https://github.com/heydamir/unslop) | Quiet chrome; one or two product-specific moments carry visual richness |
| [Emil Kowalski Skills](https://github.com/emilkowalski/skills) | Purpose-led motion, correct easing, transform/opacity-first interactions |
| [Web Design Guidelines](https://github.com/vercel-labs/agent-skills/tree/main/skills/web-design-guidelines) | Accessibility, touch targets, form states, mobile behavior and performance review |
| [GSAP](https://github.com/greensock/GSAP) | Reference for choreographed sequences; only add runtime dependency when justified |
| [Transitions.dev](https://github.com/Jakubantalik/transitions.dev) | Reusable state transitions and motion-token discipline |
| [Anthropic Frontend Design](https://github.com/anthropics/skills/tree/main/skills/frontend-design) | Brief-led visual decisions and self-critique |
| [User's Skills fork](https://github.com/edwindavid-ui/Skills) and [Meng To's Skills](https://github.com/MengTo/Skills) | User-provided 3D, visual treatment, interaction and asset direction |

Third-party skills are not copied wholesale into the product. Their relevant principles are captured in `/AGENTS.md` and `.agents/skills/iskora-saas-design/SKILL.md`. The user's brand, product requirements and working API contracts remain authoritative.

## Composition

- Start merchant screens inside the operational task: the data, next action and relevant context.
- Keep navigation and control chrome quiet; reserve richer visuals for a meaningful stockroom scene, product image or data visualization.
- Use a stable spacing scale, consistent alignment, clear section grouping and negative space.
- Keep login and registration focused, trustworthy and uncluttered.
- Do not treat merchant-managed customer contacts as customer login identities. A buyer storefront is a separate workflow and requires its own backend contract.

## Motion and 3D

Three.js is the primary technology for actual 3D content. The stockroom scene is lazy-loaded, uses instanced geometry, capped pixel ratio, resize/visibility observers, cleanup and WebGL context-loss handling. It remains animated on both mobile and desktop, as explicitly required. It may pause only when genuinely off-screen or the document is hidden, then resume.

Use Tailwind utilities for responsive composition and component states where they improve consistency; keep semantic HTML and the existing CSS token system. Use CSS for simple state feedback. GSAP is reserved for multi-step timelines where its added bundle cost is justified. Prefer transforms and opacity over layout animation. Haptics are optional direct-interaction feedback and never replace visible feedback.

Nonessential CSS motion can respect reduced-motion preferences. The explicit always-on mobile Three.js requirement is not disabled by viewport or OS motion settings.

## SaaS states, security and accessibility

- Distinguish loading, empty, error, partial and success states. Never turn API failure into an empty-state message.
- Preserve tenant isolation, server-side authorization, API contracts and payment verification.
- Forms use persistent labels, field-level errors, pending feedback and duplicate-submit protection.
- Keyboard focus is visible. Touch controls target at least 44px where practical. Color is never the only status signal.
- Keep initial load fast on older mobile hardware. Lazy-load noncritical routes and 3D code; avoid unnecessary animation dependencies.

## Verification

Run `npm run design:audit` and `npm run build`. Review 320/375/390/430px phones and 1024/1440px desktop widths when a browser is available. Verify keyboard flow, focus, labels, no horizontal overflow, API loading/empty/error states and WebGL fallback. A passing build is not proof of a successful deployment or a verified visual browser test.
