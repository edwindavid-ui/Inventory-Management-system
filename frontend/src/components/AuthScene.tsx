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

    // A small constellation of glass-like stock markers gives the scene depth without
    // turning the sign-in form into a GPU benchmark.
    const constellation = new THREE.Group();
    rig.add(constellation);
    const floatingNodes: THREE.Mesh[] = [];
    const nodeMaterials = [
      new THREE.MeshPhysicalMaterial({ color: 0x70cbbd, metalness: 0.28, roughness: 0.2, transmission: 0.08, transparent: true, opacity: 0.86, clearcoat: 0.8 }),
      new THREE.MeshStandardMaterial({ color: 0xd2a15c, metalness: 0.52, roughness: 0.24, transparent: true, opacity: 0.9 }),
      new THREE.MeshPhysicalMaterial({ color: 0x8caeb9, metalness: 0.18, roughness: 0.18, transmission: 0.12, transparent: true, opacity: 0.72 }),
    ];
    const nodeGeometry = [
      new THREE.IcosahedronGeometry(0.24, 1),
      new THREE.OctahedronGeometry(0.2, 0),
      new THREE.DodecahedronGeometry(0.18, 0),
    ];
    const nodePositions = [[-2.15, 1.85, 0.45], [2.05, 1.35, -0.35], [1.8, -0.25, 0.7], [-1.85, -0.2, -0.65], [0.15, 2.5, -1.05]];
    nodePositions.forEach(([x, y, z], index) => {
      const node = new THREE.Mesh(nodeGeometry[index % nodeGeometry.length], nodeMaterials[index % nodeMaterials.length]);
      node.position.set(x, y, z);
      node.userData.phase = index * 1.17;
      node.userData.baseY = y;
      constellation.add(node);
      floatingNodes.push(node);
    });
    const motePositions = new Float32Array(72 * 3);
    for (let i = 0; i < 72; i++) {
      motePositions[i * 3] = (Math.random() - 0.5) * 6.8;
      motePositions[i * 3 + 1] = (Math.random() - 0.5) * 4.8;
      motePositions[i * 3 + 2] = (Math.random() - 0.5) * 2.2 - 1.1;
    }
    const moteGeometry = new THREE.BufferGeometry();
    moteGeometry.setAttribute("position", new THREE.BufferAttribute(motePositions, 3));
    const motes = new THREE.Points(moteGeometry, new THREE.PointsMaterial({ color: 0xa7e2d8, size: 0.018, transparent: true, opacity: 0.62, sizeAttenuation: true }));
    constellation.add(motes);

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
      floatingNodes.forEach((node) => {
        const phase = Number(node.userData.phase);
        node.position.y = Number(node.userData.baseY) + Math.sin(time * 0.00062 + phase) * 0.16;
        node.rotation.x += delta * (0.12 + phase * 0.012);
        node.rotation.y += delta * (0.18 + phase * 0.01);
      });
      motes.rotation.y = Math.sin(time * 0.00012) * 0.08;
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
