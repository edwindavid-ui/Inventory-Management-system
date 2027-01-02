import { readFile } from "node:fs/promises";

const css = await readFile(new URL("../src/styles.css", import.meta.url), "utf8");
const scene = await readFile(new URL("../src/components/InventoryScene.tsx", import.meta.url), "utf8");
const app = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");

const checks = [
  ["brand tokens exist", /--navy:#182B3A/.test(css) && /--teal:#147D75/.test(css) && /--amber:#B7791F/.test(css)],
  ["visible keyboard focus exists", /:focus-visible/.test(css)],
  ["reduced-motion CSS fallback exists", /prefers-reduced-motion:reduce/.test(css)],
  ["no transition: all", !/transition\s*:\s*all\b/i.test(css)],
  ["no 100vw layout sizing", !/\b(?:width|min-width|max-width)\s*:\s*100vw\b/i.test(css)],
  ["44px base button target", /\.btn\{[^}]*min-height:44px/.test(css)],
  ["Three.js scene is lazy-loaded", /lazy\(\(\)=>import\("\.\/components\/InventoryScene"\)\)/.test(app)],
  ["Three.js uses instanced stock geometry", /new THREE\.InstancedMesh/.test(scene)],
  ["Three.js pixel ratio is capped", /setPixelRatio\(Math\.min/.test(scene)],
  ["Three.js visibility observer resumes animation", /new IntersectionObserver/.test(scene) && /requestAnimationFrame\(tick\)/.test(scene)],
  ["Three.js resize observer exists", /new ResizeObserver/.test(scene)],
  ["WebGL context loss is handled", /webglcontextlost/.test(scene)],
  ["Three.js resources are disposed", /renderer\.dispose\(\)/.test(scene) && /material\.dispose\(\)/.test(scene)],
  ["mobile scene remains visible", /@media\(max-width:720px\)\{\.overview-scene\{opacity:1\}/.test(css)],
  ["Three.js animation is not gated by reduced-motion", !/reducedMotion|prefers-reduced-motion/.test(scene)],
];

let failed = 0;
for (const [label, passed] of checks) {
  process.stdout.write(`${passed ? "PASS" : "FAIL"}  ${label}\n`);
  if (!passed) failed += 1;
}
if (failed) {
  process.stderr.write(`\nDesign audit failed: ${failed} check(s).\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(`\nDesign audit passed: ${checks.length} checks.\n`);
}
