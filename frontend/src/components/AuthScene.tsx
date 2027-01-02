import { useEffect, useRef } from "react";
import * as THREE from "three";

/** Lightweight, decorative brand scene for the authentication surface. */
export default function AuthScene() {
  const hostRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ alpha: true, antialias: false, powerPreference: "low-power", stencil: false, depth: true });
    } catch {
      host.dataset.webgl = "unavailable";
      return;
    }

    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.25));
    renderer.setClearColor(0x000000, 0);
    host.dataset.webgl = "ready";
    const canvas = renderer.domElement;
    canvas.setAttribute("aria-hidden", "true");
    canvas.style.width = "100%";
    canvas.style.height = "100%";
    host.appendChild(canvas);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(34, 1, 0.1, 80);
    camera.position.set(6.4, 4.5, 8.5);
    camera.lookAt(0, 0.65, 0);
    const rig = new THREE.Group();
    scene.add(rig);
    scene.add(new THREE.HemisphereLight(0xdcefeb, 0x101d28, 2.1));
    const key = new THREE.DirectionalLight(0xffffff, 2.5);
    key.position.set(4, 8, 6);
    scene.add(key);
    const glow = new THREE.PointLight(0x28a99b, 16, 14, 2);
    glow.position.set(-3, 2.5, 1);
    scene.add(glow);

    const navy = new THREE.MeshStandardMaterial({ color: 0x284455, metalness: 0.22, roughness: 0.38 });
    const teal = new THREE.MeshStandardMaterial({ color: 0x16877d, metalness: 0.18, roughness: 0.32 });
    const amber = new THREE.MeshStandardMaterial({ color: 0xb7791f, metalness: 0.24, roughness: 0.4 });
    const crateGeometry = new THREE.BoxGeometry(0.92, 0.92, 0.92);
    const crates = new THREE.Group();
    rig.add(crates);
    const positions = [
      [-1.12, 0.0, 0], [0, 0, 0], [1.12, 0, 0],
      [-0.56, 0.98, 0], [0.56, 0.98, 0], [0, 1.96, 0],
      [-1.12, 0, -1.02], [0, 0, -1.02], [1.12, 0, -1.02],
    ];
    positions.forEach(([x, y, z], index) => {
      const mesh = new THREE.Mesh(crateGeometry, [teal, navy, amber][index % 3]);
      mesh.position.set(x, y, z);
      mesh.rotation.y = index % 2 ? 0.08 : -0.06;
      crates.add(mesh);
    });
    const orbit = new THREE.Mesh(
      new THREE.TorusGeometry(2.5, 0.018, 5, 100),
      new THREE.MeshBasicMaterial({ color: 0x54b9aa, transparent: true, opacity: 0.58 })
    );
    orbit.rotation.set(1.18, 0.2, -0.28);
    orbit.position.y = 0.8;
    rig.add(orbit);
    const halo = new THREE.Mesh(
      new THREE.TorusGeometry(1.55, 0.008, 4, 90),
      new THREE.MeshBasicMaterial({ color: 0xd2a15c, transparent: true, opacity: 0.6 })
    );
    halo.rotation.set(0.4, 0.2, 0.9);
    halo.position.set(0.1, 1.05, -0.7);
    rig.add(halo);

    const resize = () => {
      const width = Math.max(1, host.clientWidth);
      const height = Math.max(1, host.clientHeight);
      renderer.setSize(width, height, false);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
    };
    resize();
    const resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(host);
    let visible = true;
    let frame = 0;
    let last = 0;
    let pointerX = 0;
    let pointerY = 0;
    let targetX = 0;
    let targetY = 0;
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      if (visible && !frame) frame = requestAnimationFrame(tick);
      if (!visible && frame) { cancelAnimationFrame(frame); frame = 0; }
    }, { threshold: 0.01 });
    observer.observe(host);
    const onPointerMove = (event: PointerEvent) => {
      const rect = host.getBoundingClientRect();
      targetX = ((event.clientX - rect.left) / Math.max(1, rect.width) - 0.5) * 0.18;
      targetY = ((event.clientY - rect.top) / Math.max(1, rect.height) - 0.5) * 0.1;
    };
    const onPointerLeave = () => { targetX = 0; targetY = 0; };
    host.addEventListener("pointermove", onPointerMove);
    host.addEventListener("pointerleave", onPointerLeave);

    function tick(time: number) {
      frame = 0;
      if (!visible) return;
      const delta = Math.min(0.04, last ? (time - last) / 1000 : 0.016);
      last = time;
      pointerX += (targetX - pointerX) * Math.min(1, delta * 3.5);
      pointerY += (targetY - pointerY) * Math.min(1, delta * 3.5);
      rig.rotation.y = pointerX + Math.sin(time * 0.0002) * 0.035;
      rig.rotation.x = -pointerY + Math.sin(time * 0.00016) * 0.012;
      crates.position.y = Math.sin(time * 0.00055) * 0.055;
      orbit.rotation.z += delta * 0.045;
      halo.rotation.y -= delta * 0.025;
      renderer.render(scene, camera);
      frame = requestAnimationFrame(tick);
    }
    renderer.render(scene, camera);
    frame = requestAnimationFrame(tick);
    const onContextLost = (event: Event) => {
      event.preventDefault();
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      host.dataset.webgl = "unavailable";
    };
    canvas.addEventListener("webglcontextlost", onContextLost, false);

    return () => {
      if (frame) cancelAnimationFrame(frame);
      observer.disconnect();
      resizeObserver.disconnect();
      host.removeEventListener("pointermove", onPointerMove);
      host.removeEventListener("pointerleave", onPointerLeave);
      canvas.removeEventListener("webglcontextlost", onContextLost);
      scene.traverse((object) => {
        if (object instanceof THREE.Mesh || object instanceof THREE.InstancedMesh) {
          object.geometry.dispose();
          const materials = Array.isArray(object.material) ? object.material : [object.material];
          materials.forEach((material) => material.dispose());
        }
      });
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    };
  }, []);

  return <div ref={hostRef} className="auth-scene-canvas" data-scene="iskora-auth" aria-hidden="true"><div className="auth-scene-fallback"><span className="auth-crate crate-a" /><span className="auth-crate crate-b" /><span className="auth-crate crate-c" /><i className="auth-orbit" /></div></div>;
}
