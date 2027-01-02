import { useEffect, useRef } from "react";
import * as THREE from "three";

export default function InventoryScene() {
  const hostRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        alpha: true,
        antialias: false,
        powerPreference: "low-power",
        stencil: false,
        depth: true,
      });
    } catch {
      host.dataset.webgl = "unavailable";
      return;
    }

    const canvas = renderer.domElement;
    canvas.setAttribute("aria-hidden", "true");
    canvas.style.width = "100%";
    canvas.style.height = "100%";
    host.appendChild(canvas);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 80);
    camera.position.set(7.6, 5.8, 9.5);
    camera.lookAt(0, 1.25, 0);

    const rig = new THREE.Group();
    scene.add(rig);

    scene.add(new THREE.HemisphereLight(0xeaf5f2, 0x233a45, 2.0));
    const key = new THREE.DirectionalLight(0xffffff, 2.3);
    key.position.set(5, 9, 6);
    scene.add(key);
    const tealLight = new THREE.PointLight(0x147d75, 17, 15, 2);
    tealLight.position.set(-4, 3, 1);
    scene.add(tealLight);

    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(16, 12),
      new THREE.MeshBasicMaterial({ color: 0xeff4f2, transparent: true, opacity: 0.55 })
    );
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = -0.04;
    rig.add(floor);

    const grid = new THREE.GridHelper(12, 24, 0x9ab7b0, 0xcbd8d5);
    grid.position.y = -0.025;
    const gridMaterials = Array.isArray(grid.material) ? grid.material : [grid.material];
    gridMaterials.forEach((material) => {
      material.transparent = true;
      material.opacity = 0.27;
    });
    rig.add(grid);

    const navy = new THREE.MeshStandardMaterial({ color: 0x182b3a, roughness: 0.58, metalness: 0.08 });
    const teal = new THREE.MeshStandardMaterial({ color: 0x147d75, roughness: 0.42, metalness: 0.12 });
    const amber = new THREE.MeshStandardMaterial({ color: 0xb7791f, roughness: 0.5, metalness: 0.08 });
    const shelf = new THREE.MeshStandardMaterial({ color: 0x9eafb0, roughness: 0.78 });

    const rack = new THREE.Group();
    rig.add(rack);
    const postGeometry = new THREE.BoxGeometry(0.12, 3.1, 0.12);
    for (const x of [-2.15, 2.15]) {
      for (const z of [-0.75, 0.75]) {
        const post = new THREE.Mesh(postGeometry, navy);
        post.position.set(x, 1.52, z);
        rack.add(post);
      }
    }
    const beamGeometry = new THREE.BoxGeometry(4.42, 0.1, 1.72);
    for (const y of [0.52, 1.55, 2.58]) {
      const beam = new THREE.Mesh(beamGeometry, shelf);
      beam.position.set(0, y, 0);
      rack.add(beam);
    }
    for (const y of [0.63, 1.66, 2.69]) {
      const brace = new THREE.Mesh(new THREE.BoxGeometry(4.2, 0.045, 0.045), teal);
      brace.position.set(0, y, 0.82);
      rack.add(brace);
    }

    const boxGeometry = new THREE.BoxGeometry(0.72, 0.72, 0.72);
    const boxMaterials = [navy, teal, amber];
    const stock = new THREE.InstancedMesh(boxGeometry, navy, 15);
    const dummy = new THREE.Object3D();
    const colors = [0x147d75, 0x182b3a, 0xb7791f, 0x668c87, 0x29495a];
    let index = 0;
    for (let row = 0; row < 3; row++) {
      for (let col = 0; col < 5; col++) {
        dummy.position.set(-1.62 + col * 0.81, 0.92 + row * 1.03, row % 2 ? -0.18 : 0.18);
        dummy.rotation.y = (col % 2 ? 1 : -1) * 0.07;
        dummy.scale.set(0.88, 0.88, 0.88);
        dummy.updateMatrix();
        stock.setMatrixAt(index, dummy.matrix);
        stock.setColorAt(index, new THREE.Color(colors[(row * 2 + col) % colors.length]));
        index++;
      }
    }
    stock.instanceMatrix.needsUpdate = true;
    if (stock.instanceColor) stock.instanceColor.needsUpdate = true;
    rack.add(stock);

    const labelMaterial = new THREE.MeshBasicMaterial({ color: 0x147d75 });
    const labelGeometry = new THREE.BoxGeometry(0.44, 0.045, 0.012);
    for (let row = 0; row < 3; row++) {
      const label = new THREE.Mesh(labelGeometry, labelMaterial);
      label.position.set(0, 0.51 + row * 1.03, 0.88);
      rack.add(label);
    }

    const ring = new THREE.Mesh(
      new THREE.TorusGeometry(2.95, 0.012, 4, 96),
      new THREE.MeshBasicMaterial({ color: 0x147d75, transparent: true, opacity: 0.34 })
    );
    ring.rotation.x = Math.PI / 2.3;
    ring.position.set(0, 1.2, -0.25);
    rig.add(ring);

    const resize = () => {
      const width = Math.max(1, host.clientWidth);
      const height = Math.max(1, host.clientHeight);
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, width < 600 ? 1 : 1.35));
      renderer.setSize(width, height, false);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
    };
    resize();

    let visible = true;
    let frame = 0;
    let pulse = 0;
    let pointerX = 0;
    let pointerY = 0;
    let targetX = 0;
    let targetY = 0;
    let last = 0;

    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      if (visible && !reducedMotion && !frame) frame = requestAnimationFrame(tick);
    }, { threshold: 0.05 });
    observer.observe(host);

    const resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(host);

    const onPointerMove = (event: PointerEvent) => {
      const rect = host.getBoundingClientRect();
      targetX = ((event.clientX - rect.left) / rect.width - 0.5) * 0.24;
      targetY = ((event.clientY - rect.top) / rect.height - 0.5) * 0.12;
    };
    const onPointerLeave = () => { targetX = 0; targetY = 0; };
    const onPointerDown = () => {
      pulse = 1;
      if ("vibrate" in navigator) navigator.vibrate(8);
    };
    host.addEventListener("pointermove", onPointerMove);
    host.addEventListener("pointerleave", onPointerLeave);
    host.addEventListener("pointerdown", onPointerDown);

    const render = () => renderer.render(scene, camera);
    function tick(time: number) {
      frame = 0;
      if (!visible) return;
      const delta = Math.min(0.04, last ? (time - last) / 1000 : 0.016);
      last = time;
      pointerX += (targetX - pointerX) * Math.min(1, delta * 4);
      pointerY += (targetY - pointerY) * Math.min(1, delta * 4);
      rig.rotation.y = pointerX + Math.sin(time * 0.00022) * 0.025;
      rig.rotation.x = -pointerY;
      ring.rotation.z += delta * 0.035;
      pulse = Math.max(0, pulse - delta * 1.6);
      tealLight.intensity = 17 + pulse * 9;
      render();
      if (!reducedMotion) frame = requestAnimationFrame(tick);
    }
    render();
    if (!reducedMotion && visible) frame = requestAnimationFrame(tick);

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
      host.removeEventListener("pointerdown", onPointerDown);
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

  return <div ref={hostRef} className="relative h-full w-full overflow-hidden" data-scene="iskora-stockroom" />;
}
