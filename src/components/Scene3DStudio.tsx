import React, { useLayoutEffect, useRef } from "react";
import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import { ThemePalette } from "../themes";

export type Scene3DType =
  | "studio_3d_stage"
  | "city_3d_blocks"
  | "planet_3d_cosmos"
  | "product_3d_showcase";

export const SCENE_3D_TYPES: ReadonlySet<string> = new Set<Scene3DType>([
  "studio_3d_stage",
  "city_3d_blocks",
  "planet_3d_cosmos",
  "product_3d_showcase",
]);

export function isScene3DType(type: string): type is Scene3DType {
  return SCENE_3D_TYPES.has(type);
}

interface Scene3DStudioProps {
  type: Scene3DType;
  theme: ThemePalette;
  localFrame: number;
  durationFrames: number;
  pulse: number;
  sceneProps?: Record<string, any>;
}

/** Deterministic PRNG so every frame renders identically across Chromium workers */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface RendererContext {
  renderer: THREE.WebGLRenderer;
  pmrem: THREE.PMREMGenerator;
  envRT: THREE.WebGLRenderTarget;
}

interface SceneState {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  update: (tGlobal: number, tLocal: number, enter: number, pulse: number) => void;
}

function disposeSceneResources(scene: THREE.Scene) {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  const textures = new Set<THREE.Texture>();

  scene.traverse((obj) => {
    const renderable = obj as THREE.Mesh | THREE.LineSegments | THREE.Points;
    if (renderable.geometry && typeof renderable.geometry.dispose === "function") {
      geometries.add(renderable.geometry);
    }
    const mat = renderable.material;
    if (mat) {
      const matList = Array.isArray(mat) ? mat : [mat];
      for (const m of matList) {
        if (!m || materials.has(m)) continue;
        materials.add(m);
        for (const val of Object.values(m)) {
          if (val && typeof val === "object" && (val as THREE.Texture).isTexture) {
            textures.add(val as THREE.Texture);
          }
        }
      }
    }
  });

  textures.forEach((tex) => tex.dispose());
  materials.forEach((mat) => mat.dispose());
  geometries.forEach((geo) => geo.dispose());
  scene.clear();
}

function buildStudio3DStage(
  scene: THREE.Scene,
  camera: THREE.PerspectiveCamera,
  theme: ThemePalette
) {
  const accent = new THREE.Color(theme.accent || "#2F80ED");
  const sec = new THREE.Color(theme.secondaryAccent || "#38BDF8");
  const bg = new THREE.Color("#05070e");
  scene.background = bg;
  scene.fog = new THREE.FogExp2(bg, 0.048);

  // Studio lights
  const keyLight = new THREE.SpotLight(0xffffff, 110, 40, Math.PI / 4, 0.55, 1.5);
  keyLight.position.set(5, 10, 7);
  keyLight.castShadow = true;
  scene.add(keyLight);

  const rimLight = new THREE.PointLight(accent, 55, 25);
  rimLight.position.set(-5.5, 4, -4);
  scene.add(rimLight);

  const fillLight = new THREE.PointLight(sec, 35, 22);
  fillLight.position.set(5.5, 2.5, 4.5);
  scene.add(fillLight);

  // Glossy reflective dark studio floor
  const floorMat = new THREE.MeshStandardMaterial({
    color: 0x090c16,
    metalness: 0.88,
    roughness: 0.16,
  });
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), floorMat);
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -2.1;
  floor.receiveShadow = true;
  scene.add(floor);

  const grid = new THREE.GridHelper(32, 32, accent, new THREE.Color("#162238"));
  grid.position.y = -2.08;
  (grid.material as THREE.Material).transparent = true;
  (grid.material as THREE.Material).opacity = 0.42;
  scene.add(grid);

  // Center hero assembly
  const heroGroup = new THREE.Group();
  scene.add(heroGroup);

  const coreMat = new THREE.MeshPhysicalMaterial({
    color: 0x161d2e,
    metalness: 0.92,
    roughness: 0.14,
    clearcoat: 1.0,
    clearcoatRoughness: 0.08,
  });
  const core = new THREE.Mesh(new THREE.BoxGeometry(2.15, 2.15, 2.15), coreMat);
  core.castShadow = true;
  heroGroup.add(core);

  // Glowing edges wireframe on hero cube
  const edgeSrcGeo = new THREE.BoxGeometry(2.2, 2.2, 2.2);
  const edgeGeo = new THREE.EdgesGeometry(edgeSrcGeo);
  edgeSrcGeo.dispose();
  const edgeMat = new THREE.LineBasicMaterial({ color: accent });
  const edges = new THREE.LineSegments(edgeGeo, edgeMat);
  heroGroup.add(edges);

  // Glowing inner core crystal
  const crystal = new THREE.Mesh(
    new THREE.OctahedronGeometry(0.95, 0),
    new THREE.MeshStandardMaterial({
      color: accent,
      emissive: accent,
      emissiveIntensity: 2.2,
      metalness: 0.4,
      roughness: 0.15,
    })
  );
  heroGroup.add(crystal);

  // Gyroscopic energy rings
  const ringMat = new THREE.MeshStandardMaterial({
    color: accent,
    emissive: accent,
    emissiveIntensity: 1.8,
    metalness: 0.85,
    roughness: 0.15,
  });
  const ring1 = new THREE.Mesh(new THREE.TorusGeometry(2.35, 0.055, 16, 80), ringMat);
  heroGroup.add(ring1);

  const ring2 = new THREE.Mesh(
    new THREE.TorusGeometry(2.85, 0.035, 16, 80),
    new THREE.MeshStandardMaterial({
      color: sec,
      emissive: sec,
      emissiveIntensity: 1.4,
      metalness: 0.8,
      roughness: 0.2,
    })
  );
  heroGroup.add(ring2);

  // 4 floating brushed-metal satellite blocks (like @bytebene feature cubes)
  const satMat = new THREE.MeshPhysicalMaterial({
    color: 0xd8e2f2,
    metalness: 0.85,
    roughness: 0.18,
    clearcoat: 0.9,
  });
  const satGeo = new THREE.BoxGeometry(0.72, 0.72, 0.72);
  const satWireSrcGeo = new THREE.BoxGeometry(0.75, 0.75, 0.75);
  const satWireGeo = new THREE.EdgesGeometry(satWireSrcGeo);
  satWireSrcGeo.dispose();
  const satWireMatA = new THREE.LineBasicMaterial({ color: accent });
  const satWireMatB = new THREE.LineBasicMaterial({ color: sec });
  const satellites: { mesh: THREE.Mesh; angle: number; radius: number; yOff: number }[] = [];
  for (let i = 0; i < 4; i++) {
    const m = new THREE.Mesh(satGeo, satMat);
    m.castShadow = true;
    const wire = new THREE.LineSegments(satWireGeo, i % 2 === 0 ? satWireMatA : satWireMatB);
    m.add(wire);
    scene.add(m);
    satellites.push({
      mesh: m,
      angle: (i * Math.PI) / 2,
      radius: 3.35,
      yOff: i % 2 === 0 ? 0.85 : -0.75,
    });
  }

  // Scanning laser plane
  const laser = new THREE.Mesh(
    new THREE.PlaneGeometry(8, 0.06),
    new THREE.MeshBasicMaterial({
      color: accent,
      transparent: true,
      opacity: 0.85,
      side: THREE.DoubleSide,
    })
  );
  scene.add(laser);

  // Floating 3D depth particles
  const rand = mulberry32(4201);
  const pCount = 160;
  const pPos = new Float32Array(pCount * 3);
  for (let i = 0; i < pCount; i++) {
    pPos[i * 3] = (rand() - 0.5) * 16;
    pPos[i * 3 + 1] = (rand() - 0.5) * 14;
    pPos[i * 3 + 2] = (rand() - 0.5) * 14;
  }
  const pGeo = new THREE.BufferGeometry();
  pGeo.setAttribute("position", new THREE.BufferAttribute(pPos, 3));
  const points = new THREE.Points(
    pGeo,
    new THREE.PointsMaterial({ color: sec, size: 0.07, transparent: true, opacity: 0.75 })
  );
  scene.add(points);

  return (tGlobal: number, tLocal: number, enter: number, pulse: number) => {
    const camAngle = Math.sin(tGlobal * 0.42) * 0.48;
    const camDist = 13.8 - enter * 1.4 - Math.sin(tLocal * 0.5) * 0.55;
    camera.position.set(
      Math.sin(camAngle) * camDist,
      1.9 + Math.cos(tGlobal * 0.55) * 0.4,
      Math.cos(camAngle) * camDist
    );
    camera.lookAt(0, -0.1, 0);

    const scale = 0.25 + 0.75 * enter + pulse * 0.06;
    heroGroup.scale.setScalar(scale);
    heroGroup.position.y = Math.sin(tGlobal * 1.8) * 0.18 + (1 - enter) * -1.4;
    core.rotation.set(tGlobal * 0.55, tGlobal * 0.8, 0.2);
    edges.rotation.copy(core.rotation);
    crystal.rotation.set(-tGlobal * 1.1, tGlobal * 1.4, 0);
    ring1.rotation.set(Math.PI / 3 + tGlobal * 0.65, tGlobal * 0.9, 0);
    ring2.rotation.set(-Math.PI / 4 - tGlobal * 0.5, -tGlobal * 0.7, tGlobal * 0.3);

    satellites.forEach((s, idx) => {
      const a = s.angle + tGlobal * 0.72;
      const r = s.radius * (0.45 + 0.55 * enter);
      s.mesh.position.set(
        Math.cos(a) * r,
        s.yOff + Math.sin(tGlobal * 2.1 + idx) * 0.32,
        Math.sin(a) * r
      );
      s.mesh.rotation.set(tGlobal * 0.9 + idx, tGlobal * 1.1, 0);
    });

    laser.position.y = Math.sin(tGlobal * 2.4) * 1.65;
    laser.position.z = 1.6;
    points.rotation.y = tGlobal * 0.06;
    rimLight.intensity = 50 + pulse * 45;
  };
}

function buildCity3DBlocks(
  scene: THREE.Scene,
  camera: THREE.PerspectiveCamera,
  theme: ThemePalette
) {
  const isNight = theme.id === "cityNight" || theme.id === "ps2Retro" || theme.id === "studio3dBlue";
  const bg = new THREE.Color(isNight ? "#080d1d" : "#cfe8ff");
  scene.background = bg;
  scene.fog = new THREE.FogExp2(bg, isNight ? 0.036 : 0.025);

  // Sun / moon directional light + warm hemisphere
  const hemi = new THREE.HemisphereLight(
    isNight ? 0x3b82f6 : 0xffffff,
    isNight ? 0x0f172a : 0x7da5c9,
    isNight ? 0.9 : 1.5
  );
  scene.add(hemi);

  const sun = new THREE.DirectionalLight(isNight ? 0x93c5fd : 0xfff6e5, isNight ? 1.8 : 2.8);
  sun.position.set(10, 18, 12);
  sun.castShadow = true;
  scene.add(sun);

  // Shared unit box geometry + shared palette/roof/window materials (massive geometry/material reduction)
  const unitBoxGeo = new THREE.BoxGeometry(1, 1, 1);

  // City base plate
  const basePlate = new THREE.Mesh(
    unitBoxGeo,
    new THREE.MeshStandardMaterial({
      color: isNight ? 0x11182c : 0x475569,
      roughness: 0.75,
      metalness: 0.15,
    })
  );
  basePlate.scale.set(15.5, 0.7, 15.5);
  basePlate.position.y = -0.35;
  basePlate.receiveShadow = true;
  scene.add(basePlate);

  // Roads cross
  const roadMat = new THREE.MeshStandardMaterial({ color: isNight ? 0x1e293b : 0x2b3445, roughness: 0.9 });
  const road1 = new THREE.Mesh(unitBoxGeo, roadMat);
  road1.scale.set(15.6, 0.04, 1.8);
  road1.position.y = 0.02;
  scene.add(road1);
  const road2 = new THREE.Mesh(unitBoxGeo, roadMat);
  road2.scale.set(1.8, 0.04, 15.6);
  road2.position.y = 0.02;
  scene.add(road2);

  // Stylized toy-brick buildings
  const palette = isNight
    ? [0x1e3a8a, 0x312e81, 0x0f766e, 0x4c1d95, 0x1e293b, 0x0c4a6e]
    : [0xff5a5f, 0xffb703, 0x06b68a, 0x3a86ff, 0xfb8500, 0x8338ec, 0xf1f5f9];
  const winColor = isNight ? 0xfef08a : 0xe0f2fe;

  const bodyMats = palette.map(
    (col) =>
      new THREE.MeshStandardMaterial({
        color: col,
        roughness: isNight ? 0.35 : 0.42,
        metalness: isNight ? 0.45 : 0.1,
      })
  );
  const roofMat = new THREE.MeshStandardMaterial({
    color: isNight ? 0x38bdf8 : 0xffffff,
    emissive: isNight ? 0x38bdf8 : 0x000000,
    emissiveIntensity: isNight ? 0.7 : 0,
    roughness: 0.3,
  });
  const winMat = new THREE.MeshStandardMaterial({
    color: winColor,
    emissive: winColor,
    emissiveIntensity: isNight ? 1.5 : 0.25,
  });

  const rand = mulberry32(9007);
  const buildings: { group: THREE.Group; targetH: number; delay: number }[] = [];

  for (let gx = -3; gx <= 3; gx++) {
    for (let gz = -3; gz <= 3; gz++) {
      if (gx === 0 || gz === 0) continue; // keep main avenue clear!
      const x = gx * 2.05;
      const z = gz * 2.05;
      const w = 1.15 + rand() * 0.45;
      const d = 1.15 + rand() * 0.45;
      const h = 1.3 + rand() * 4.4;
      const matIdx = Math.floor(rand() * bodyMats.length);

      const grp = new THREE.Group();
      grp.position.set(x, 0, z);

      const body = new THREE.Mesh(unitBoxGeo, bodyMats[matIdx]);
      body.scale.set(w, h, d);
      body.position.y = h / 2;
      body.castShadow = true;
      body.receiveShadow = true;
      grp.add(body);

      // Roof cap
      const roof = new THREE.Mesh(unitBoxGeo, roofMat);
      roof.scale.set(w * 0.82, 0.18, d * 0.82);
      roof.position.y = h + 0.09;
      grp.add(roof);

      // Glowing windows strips on front/side
      const rows = Math.min(5, Math.max(2, Math.floor(h * 1.15)));
      for (let r = 0; r < rows; r++) {
        const wy = 0.45 + r * ((h - 0.7) / Math.max(1, rows));
        const strip = new THREE.Mesh(unitBoxGeo, winMat);
        strip.scale.set(w * 0.68, 0.16, d + 0.03);
        strip.position.y = wy;
        grp.add(strip);
      }

      scene.add(grp);
      buildings.push({ group: grp, targetH: h, delay: (Math.abs(gx) + Math.abs(gz)) * 0.05 });
    }
  }

  // Animated toy cars cruising the avenues
  const carColors = [0xff4d6d, 0xfacc15, 0x38bdf8, 0x34d399];
  const cars = carColors.map((c, idx) => {
    const car = new THREE.Mesh(
      unitBoxGeo,
      new THREE.MeshStandardMaterial({
        color: c,
        emissive: isNight ? c : 0x000000,
        emissiveIntensity: isNight ? 0.9 : 0,
        roughness: 0.25,
      })
    );
    car.scale.set(idx % 2 === 0 ? 0.75 : 0.42, 0.32, idx % 2 === 0 ? 0.42 : 0.75);
    car.position.y = 0.22;
    scene.add(car);
    return car;
  });

  return (tGlobal: number, _tLocal: number, enter: number, pulse: number) => {
    const orbit = 0.68 + Math.sin(tGlobal * 0.32) * 0.38;
    const dist = 21.5 - enter * 1.8;
    camera.position.set(Math.sin(orbit) * dist, 14.5 + Math.sin(tGlobal * 0.45) * 0.9, Math.cos(orbit) * dist);
    camera.lookAt(0, 1.0, 0);

    buildings.forEach((b) => {
      const progress = Math.max(0.05, Math.min(1, (enter - b.delay) / (1 - b.delay)));
      b.group.scale.y = progress * (1 + pulse * 0.04);
    });

    cars.forEach((car, idx) => {
      const speed = 2.6 + idx * 0.45;
      const pos = ((tGlobal * speed + idx * 3.5) % 14) - 7;
      if (idx % 2 === 0) {
        car.position.set(idx === 0 ? pos : -pos, 0.22, idx === 0 ? 0.42 : -0.42);
      } else {
        car.position.set(idx === 1 ? 0.42 : -0.42, 0.22, idx === 1 ? pos : -pos);
      }
    });
  };
}

function buildPlanet3DCosmos(
  scene: THREE.Scene,
  camera: THREE.PerspectiveCamera,
  theme: ThemePalette
) {
  const accent = new THREE.Color("#FF9F1C");
  const sec = new THREE.Color(theme.secondaryAccent || "#38BDF8");
  scene.background = new THREE.Color("#03040a");

  const key = new THREE.PointLight(0xffb454, 140, 40);
  key.position.set(5, 4, 6);
  scene.add(key);

  const rim = new THREE.PointLight(sec, 70, 30);
  rim.position.set(-6, -3, -5);
  scene.add(rim);

  const system = new THREE.Group();
  system.rotation.z = 0.32;
  scene.add(system);

  // Dark obsidian singularity / planet sphere
  const sphere = new THREE.Mesh(
    new THREE.SphereGeometry(1.75, 48, 48),
    new THREE.MeshPhysicalMaterial({
      color: 0x05070f,
      metalness: 0.95,
      roughness: 0.08,
      clearcoat: 1.0,
    })
  );
  system.add(sphere);

  // Glowing accretion halo ring
  const halo = new THREE.Mesh(
    new THREE.TorusGeometry(1.86, 0.08, 24, 100),
    new THREE.MeshStandardMaterial({
      color: 0xffd18c,
      emissive: accent,
      emissiveIntensity: 3.0,
    })
  );
  system.add(halo);

  // Tilted accretion disk
  const disk1 = new THREE.Mesh(
    new THREE.TorusGeometry(3.2, 0.48, 20, 120),
    new THREE.MeshStandardMaterial({
      color: accent,
      emissive: accent,
      emissiveIntensity: 1.6,
      roughness: 0.3,
      metalness: 0.5,
      transparent: true,
      opacity: 0.88,
    })
  );
  disk1.scale.z = 0.14;
  disk1.rotation.x = Math.PI / 2.25;
  system.add(disk1);

  const disk2 = new THREE.Mesh(
    new THREE.TorusGeometry(4.35, 0.14, 16, 120),
    new THREE.MeshStandardMaterial({
      color: sec,
      emissive: sec,
      emissiveIntensity: 1.8,
      transparent: true,
      opacity: 0.72,
    })
  );
  disk2.scale.z = 0.2;
  disk2.rotation.x = Math.PI / 2.25;
  system.add(disk2);

  // Orbiting satellite moon
  const moon = new THREE.Mesh(
    new THREE.IcosahedronGeometry(0.42, 2),
    new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.35, metalness: 0.6 })
  );
  system.add(moon);

  // 350 deep-space stars
  const rand = mulberry32(1337);
  const sCount = 350;
  const sPos = new Float32Array(sCount * 3);
  for (let i = 0; i < sCount; i++) {
    sPos[i * 3] = (rand() - 0.5) * 34;
    sPos[i * 3 + 1] = (rand() - 0.5) * 34;
    sPos[i * 3 + 2] = -2 - rand() * 24;
  }
  const sGeo = new THREE.BufferGeometry();
  sGeo.setAttribute("position", new THREE.BufferAttribute(sPos, 3));
  const stars = new THREE.Points(
    sGeo,
    new THREE.PointsMaterial({ color: 0xffffff, size: 0.085, transparent: true, opacity: 0.88 })
  );
  scene.add(stars);

  return (tGlobal: number, _tLocal: number, enter: number, pulse: number) => {
    const camAngle = Math.sin(tGlobal * 0.36) * 0.38;
    const dist = 15.2 - enter * 1.4;
    camera.position.set(Math.sin(camAngle) * dist, 2.0 + Math.cos(tGlobal * 0.5) * 0.45, Math.cos(camAngle) * dist);
    camera.lookAt(0, 0, 0);

    system.scale.setScalar(0.35 + 0.65 * enter + pulse * 0.05);
    disk1.rotation.z = tGlobal * 0.85;
    disk2.rotation.z = -tGlobal * 0.55;
    halo.rotation.y = tGlobal * 0.4;
    moon.position.set(Math.cos(tGlobal * 1.1) * 4.5, Math.sin(tGlobal * 1.1) * 0.6, Math.sin(tGlobal * 1.1) * 4.5);
    moon.rotation.y = tGlobal * 1.5;
    stars.rotation.z = tGlobal * 0.025;
  };
}

function buildProduct3DShowcase(
  scene: THREE.Scene,
  camera: THREE.PerspectiveCamera,
  theme: ThemePalette
) {
  const accent = new THREE.Color(theme.accent || "#10B981");
  const sec = new THREE.Color(theme.secondaryAccent || "#38BDF8");
  const bg = new THREE.Color("#060a12");
  scene.background = bg;
  scene.fog = new THREE.FogExp2(bg, 0.045);

  const spot = new THREE.SpotLight(0xffffff, 130, 35, Math.PI / 4, 0.5, 1.5);
  spot.position.set(4, 11, 8);
  spot.castShadow = true;
  scene.add(spot);

  const accentLight = new THREE.PointLight(accent, 65, 24);
  accentLight.position.set(-4, 5, 3);
  scene.add(accentLight);

  // Reflective pedestal & floor
  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(36, 36),
    new THREE.MeshStandardMaterial({ color: 0x090e1a, metalness: 0.9, roughness: 0.14 })
  );
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -2.0;
  floor.receiveShadow = true;
  scene.add(floor);

  const podium = new THREE.Mesh(
    new THREE.CylinderGeometry(3.8, 4.1, 0.36, 48),
    new THREE.MeshPhysicalMaterial({ color: 0x131a2c, metalness: 0.85, roughness: 0.18, clearcoat: 1 })
  );
  podium.position.y = -1.82;
  scene.add(podium);

  const podiumRing = new THREE.Mesh(
    new THREE.TorusGeometry(3.95, 0.045, 16, 80),
    new THREE.MeshStandardMaterial({ color: accent, emissive: accent, emissiveIntensity: 2.2 })
  );
  podiumRing.rotation.x = Math.PI / 2;
  podiumRing.position.y = -1.64;
  scene.add(podiumRing);

  // 6 extruded glowing 3D data bars rising in a sleek arc
  const heights = [1.2, 1.9, 2.5, 3.2, 4.0, 5.1];
  const bars: { mesh: THREE.Mesh; targetH: number; idx: number }[] = [];
  heights.forEach((h, idx) => {
    const isTop = idx === heights.length - 1;
    const mat = new THREE.MeshPhysicalMaterial({
      color: isTop ? accent : sec,
      emissive: isTop ? accent : sec,
      emissiveIntensity: isTop ? 1.45 : 0.45,
      metalness: 0.72,
      roughness: 0.16,
      clearcoat: 1.0,
    });
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.72, h, 0.72), mat);
    mesh.position.set(-2.5 + idx * 1.0, -1.64 + h / 2, idx % 2 === 0 ? 0.25 : -0.25);
    mesh.castShadow = true;
    scene.add(mesh);
    bars.push({ mesh, targetH: h, idx });
  });

  // Floating glass monolith prism above podium (transparent instead of transmission avoids double-pass full-frame render)
  const prism = new THREE.Mesh(
    new THREE.OctahedronGeometry(0.85, 0),
    new THREE.MeshPhysicalMaterial({
      color: 0xffffff,
      metalness: 0.2,
      roughness: 0.06,
      transparent: true,
      opacity: 0.72,
      clearcoat: 1.0,
      emissive: accent,
      emissiveIntensity: 0.45,
    })
  );
  prism.position.set(2.5, 3.6, 0);
  scene.add(prism);

  return (tGlobal: number, _tLocal: number, enter: number, pulse: number) => {
    const angle = -0.35 + Math.sin(tGlobal * 0.4) * 0.42;
    const dist = 15.8 - enter * 1.2;
    camera.position.set(Math.sin(angle) * dist, 3.0 + Math.cos(tGlobal * 0.5) * 0.4, Math.cos(angle) * dist);
    camera.lookAt(0, 0.85, 0);

    bars.forEach((b) => {
      const delay = b.idx * 0.08;
      const p = Math.max(0.05, Math.min(1, (enter - delay) / (1 - delay)));
      const beatBoost = b.idx === bars.length - 1 ? 1 + pulse * 0.08 : 1 + pulse * 0.02;
      const curH = b.targetH * p * beatBoost;
      b.mesh.scale.y = Math.max(0.05, p * beatBoost);
      b.mesh.position.y = -1.64 + curH / 2;
    });

    prism.rotation.set(tGlobal * 0.8, tGlobal * 1.25, 0);
    prism.position.y = 3.65 + Math.sin(tGlobal * 2.2) * 0.28;
  };
}

export const Scene3DStudio: React.FC<Scene3DStudioProps> = ({
  type,
  theme,
  localFrame,
  pulse,
}) => {
  const frame = useCurrentFrame();
  const { width, height, fps } = useVideoConfig();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<RendererContext | null>(null);
  const sceneRef = useRef<SceneState | null>(null);

  // Reuse ONE WebGLRenderer + PMREMGenerator + RoomEnvironment per canvas (only recreate on size change)
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: false,
      powerPreference: "high-performance",
      preserveDrawingBuffer: true,
    });
    renderer.setPixelRatio(1);
    renderer.setSize(width, height, false);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.25;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    // Offline studio IBL reflections (no external HDRI network calls!)
    const pmrem = new THREE.PMREMGenerator(renderer);
    const roomEnv = new RoomEnvironment();
    const envRT = pmrem.fromScene(roomEnv, 0.04);
    roomEnv.dispose();

    const ctx: RendererContext = { renderer, pmrem, envRT };
    rendererRef.current = ctx;

    return () => {
      if (sceneRef.current) {
        disposeSceneResources(sceneRef.current.scene);
        sceneRef.current = null;
      }
      envRT.dispose();
      pmrem.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      if (rendererRef.current === ctx) rendererRef.current = null;
    };
  }, [width, height]);

  // Swap only lightweight scene graph on type/theme change, disposing previous GPU resources cleanly
  useLayoutEffect(() => {
    const gpu = rendererRef.current;
    if (!gpu) return;

    const scene = new THREE.Scene();
    scene.environment = gpu.envRT.texture;

    const camera = new THREE.PerspectiveCamera(42, width / height, 0.1, 120);

    let update: SceneState["update"];
    if (type === "city_3d_blocks") {
      update = buildCity3DBlocks(scene, camera, theme);
    } else if (type === "planet_3d_cosmos") {
      update = buildPlanet3DCosmos(scene, camera, theme);
    } else if (type === "product_3d_showcase") {
      update = buildProduct3DShowcase(scene, camera, theme);
    } else {
      update = buildStudio3DStage(scene, camera, theme);
    }

    const state: SceneState = { scene, camera, update };
    sceneRef.current = state;

    return () => {
      disposeSceneResources(scene);
      if (sceneRef.current === state) sceneRef.current = null;
    };
  }, [type, theme.id, width, height]);

  // Deterministic frame-by-frame WebGL draw synchronized to Remotion's frame clock
  useLayoutEffect(() => {
    const gpu = rendererRef.current;
    const eng = sceneRef.current;
    if (!gpu || !eng) return;
    const enter = spring({
      frame: localFrame,
      fps,
      config: { damping: 14, stiffness: 110, mass: 0.9 },
    });
    const tGlobal = frame / fps;
    const tLocal = localFrame / fps;
    eng.update(tGlobal, tLocal, enter, pulse);
    gpu.renderer.render(eng.scene, eng.camera);
    gpu.renderer.getContext().flush();
  }, [frame, localFrame, fps, pulse, type, theme.id]);

  return (
    <canvas
      ref={canvasRef}
      width={width}
      height={height}
      style={{
        position: "absolute",
        inset: 0,
        width: "100%",
        height: "100%",
        display: "block",
      }}
    />
  );
};

/** Helper to split a short headline so the final keyword glows in accent color (like @bytebene) */
export function splitHeadlineAccent(headline: string): { lead: string; keyword: string } {
  const clean = headline.trim();
  const parts = clean.split(/\s+/);
  if (parts.length <= 1) return { lead: "", keyword: clean };
  return {
    lead: parts.slice(0, -1).join(" "),
    keyword: parts[parts.length - 1],
  };
}

export function getCinema3DFade(localFrame: number, durationFrames: number): number {
  const fadeIn = interpolate(localFrame, [0, 12], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
  const fadeOut = interpolate(localFrame, [Math.max(12, durationFrames - 10), durationFrames], [1, 0.85], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  return fadeIn * fadeOut;
}
