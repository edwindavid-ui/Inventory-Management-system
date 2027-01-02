# ISKORA visual system

ISKORA uses a restrained editorial interface: deep navy structure, teal actions, amber emphasis, generous negative space and a quiet neutral canvas.

## Reference direction

The implementation draws from the user's Nine Words reference and the user's fork of Meng To's Agent Skills repository:

- https://github.com/edwindavid-ui/Skills
- https://github.com/MengTo/Skills

The visual language borrows the principles, not a literal clone of a demo: strong type scale, asymmetric composition, monochrome foundations, layered depth, tactile micro-interactions, a clear 3D focal object and scroll-aware motion.

## Nine design principles

1. **Type scale** — editorial headings, compact uppercase section labels and tabular financial figures.
2. **Negative space** — clear grouping, restrained density and room around high-value information.
3. **Monochrome foundation** — navy/white/neutral surfaces; teal is reserved for primary actions and positive states, amber for attention.
4. **Asymmetric grid** — a split authentication story and a wide dashboard hero balanced against modular metric and data panels.
5. **Micro-interactions** — purposeful hover, press, focus and loading states; controls remain semantic HTML.
6. **3D focal object** — lightweight CSS 3D stockroom geometry instead of a heavyweight WebGL scene.
7. **Softbox / HDRI-inspired lighting** — layered radial highlights, specular edges and soft contact shadows, without requiring large environment maps.
8. **Parallax layers** — subtle scroll-linked movement where supported, with static layout fallback.
9. **Scroll-driven reveal** — native view/scroll timelines as progressive enhancement; reduced-motion users receive a settled layout.

## Performance and accessibility constraints

- No new runtime dependencies for the visual layer.
- No continuous WebGL render loop or large 3D asset downloads.
- Preserve responsive behavior on small screens and older mobile hardware.
- Respect `prefers-reduced-motion`; motion is decorative and never required to understand or operate the interface.
- Use visible keyboard focus, semantic buttons and readable contrast.
- Keep the UI useful when `backdrop-filter` and scroll timelines are unavailable.

## Current scope

The design system applies to the authentication experience, workspace shell, dashboard hero, metric cards, data panels, tables and payment detail states. New screens should reuse these tokens and patterns rather than introducing a second visual language.
