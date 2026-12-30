'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { cn } from '@/lib/utils';
import { disposeFaces, faceStyle, faceTexture, floorTexture, railTexture, rackTag, type FaceStyle } from './server-faces';

export interface SceneDevice {
  id: string;
  hostname: string | null;
  status: string;
  type: string;
  model: string;
  customer: string | null;
  powerW: number | null;
  inletC: number | null;
  bottom?: number;
  units?: number;
  conflict?: boolean;
  /** A multi-node or blade chassis: its nodes by slot */
  nodes?: Array<SceneDevice & { slot: string | null }>;
}
export interface SceneRack {
  id: string;
  name: string;
  room: string | null;
  heightU: number;
  usedU: number;
  devices: Array<SceneDevice & { bottom: number; units: number; conflict: boolean }>;
  unplaced: SceneDevice[];
}
export interface Scene {
  id: string;
  name: string;
  racks: SceneRack[];
}

type Mode = 'status' | 'temperature' | 'power';

// Real-world proportions (metres): 1U = 44.45 mm, 600 mm wide, 1 m deep racks, 19" (482.6 mm) mounting width
const U = 0.04445;
const RACK_W = 0.6;
const RACK_D = 1.0;
const GAP = 0.012;
const AISLE = 1.8;
const MOUNT_W = 0.4826;
const PLINTH = 0.07;
const FRONT_Z = RACK_D / 2 - 0.07;
const DEVICE_D = 0.72;

const STATUS_COLOR: Record<string, string> = {
  ONLINE: '#22e3a0',
  DEGRADED: '#f5a524',
  CRITICAL: '#ff3b5c',
  OFFLINE: '#5b6577',
  MAINTENANCE: '#8b5cf6',
  UNKNOWN: '#5b6577',
};

/** Blue (cool) → green → amber → red (hot) for 0..1. */
function heat(t: number) {
  const c = new THREE.Color();
  c.setHSL((1 - Math.min(1, Math.max(0, t))) * 0.62, 0.95, 0.55);
  return c;
}

function colorFor(d: SceneDevice, mode: Mode, maxW: number) {
  if (mode === 'temperature') return d.inletC == null ? new THREE.Color('#3a4352') : heat((d.inletC - 18) / 17);
  if (mode === 'power') return d.powerW == null ? new THREE.Color('#3a4352') : heat(d.powerW / Math.max(1, maxW));
  return new THREE.Color(STATUS_COLOR[d.status] ?? STATUS_COLOR.UNKNOWN);
}

/**
 * Rows of racks, front row first. Racks named like R1R5 (row 1, rack 5) are put in their row and order by name,
 * whatever their room says (rooms are typed by hand: "1St Floor", "1st", empty); others are grouped by room.
 */
export function rackRows(racks: SceneRack[]): SceneRack[][] {
  const rows = new Map<string, Array<{ rack: SceneRack; n: number }>>();
  for (const rack of racks) {
    const m = /^R(\d+)\s*R(\d+)$/i.exec(rack.name.trim());
    const key = m ? `row ${Number(m[1]).toString().padStart(3, '0')}` : `room ${(rack.room ?? '').trim().toLowerCase()}`;
    rows.set(key, [...(rows.get(key) ?? []), { rack, n: m ? Number(m[2]) : Number.NaN }]);
  }
  return [...rows.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, list]) =>
      list
        .sort((a, b) => (Number.isNaN(a.n) || Number.isNaN(b.n) ? a.rack.name.localeCompare(b.rack.name, undefined, { numeric: true }) : a.n - b.n))
        .map((x) => x.rack),
    );
}

/**
 * The location as a 3D room of real-looking racks: open steel frames with green side panels on a perforated
 * raised floor, every server at its U position with a front panel in its maker's style, a status light and a
 * status strip on its rack ear (coloured by status, intake temperature or power). Drag to turn, Ctrl + scroll to
 * zoom, click a server to open it.
 */
export function Datacenter3D({ scene, className }: { scene: Scene; className?: string }) {
  const router = useRouter();
  const host = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<Mode>('status');
  const modeRef = useRef<Mode>('status');
  const recolor = useRef<() => void>(() => undefined);
  // Which row the camera stands in front of (rows in front of it are hidden); -1 = all rows from above
  const [focus, setFocus] = useState(0);
  const focusRef = useRef(0);
  const applyFocus = useRef<() => void>(() => undefined);
  const rowNames = useMemo(
    () => rackRows(scene.racks).map((row, i) => /^R(\d+)\s*R\d+$/i.exec(row[0]?.name.trim() ?? '')?.[1] ? `R${Number(/^R(\d+)/i.exec(row[0].name.trim())![1])}` : row[0]?.room?.trim() || `Row ${i + 1}`),
    [scene],
  );
  const [hover, setHover] = useState<{ d: SceneDevice; rack: string; x: number; y: number } | null>(null);

  useEffect(() => {
    modeRef.current = mode;
    recolor.current();
  }, [mode]);

  useEffect(() => {
    focusRef.current = focus;
    applyFocus.current();
  }, [focus]);

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const lite = document.documentElement.hasAttribute('data-lite');
    const width = el.clientWidth;
    const height = el.clientHeight;

    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    renderer.setPixelRatio(lite ? 1 : Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    el.appendChild(renderer.domElement);
    const aniso = renderer.capabilities.getMaxAnisotropy();

    const world = new THREE.Scene();
    world.background = new THREE.Color(0x020304);
    world.fog = new THREE.Fog(0x020304, 9, 26);
    const camera = new THREE.PerspectiveCamera(38, width / height, 0.05, 200);
    // A neutral room reflected in the metal, so steel and bezels read as metal instead of black
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envMap = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    world.environment = envMap;
    world.environmentIntensity = 0.45;

    // Neutral data-hall lighting: soft fill plus a key light from the front aisle
    world.add(new THREE.HemisphereLight(0xf2f6ff, 0x1a1c20, 1.1));
    world.add(new THREE.AmbientLight(0xffffff, 0.35));
    const key = new THREE.DirectionalLight(0xffffff, 2.2);
    key.position.set(1.5, 4.5, 6);
    world.add(key);
    const rim = new THREE.DirectionalLight(0xcfe3ff, 0.6);
    rim.position.set(-4, 3, -5);
    world.add(rim);

    // Layout: one row per hall, racks side by side, cold aisle between rows
    const rowList = rackRows(scene.racks);
    const longest = Math.max(1, ...rowList.map((r) => r.length));
    const totalW = longest * (RACK_W + GAP);
    const totalD = rowList.length * (RACK_D + AISLE) - AISLE;
    const tallest = Math.max(42, ...scene.racks.map((r) => r.heightU)) * U + PLINTH + 0.1;
    const maxW = Math.max(1, ...scene.racks.flatMap((r) => r.devices.map((d) => d.powerW ?? 0)));

    const disposables: Array<{ dispose: () => void }> = [];
    const track = <T extends { dispose: () => void }>(x: T) => (disposables.push(x), x);

    // Perforated raised floor, 600 mm tiles
    const span = Math.max(totalW, totalD) + 60;
    const floorTex = track(floorTexture(aniso));
    floorTex.repeat.set(span / 0.6, span / 0.6);
    const floor = new THREE.Mesh(track(new THREE.PlaneGeometry(span, span)), track(new THREE.MeshStandardMaterial({ map: floorTex, roughness: 0.8, metalness: 0.1, color: 0xb8bcc2 })));
    floor.rotation.x = -Math.PI / 2;
    world.add(floor);

    const steel = track(new THREE.MeshStandardMaterial({ color: 0x15171a, roughness: 0.55, metalness: 0.75 }));
    const panel = track(new THREE.MeshStandardMaterial({ color: 0x4cc94c, roughness: 0.5, metalness: 0.15, emissive: 0x0f3a10, emissiveIntensity: 0.5 }));
    const backPanel = track(new THREE.MeshStandardMaterial({ color: 0x07080a, roughness: 0.9, metalness: 0.3 }));
    const railTex = track(railTexture());
    const deviceSide = track(new THREE.MeshStandardMaterial({ color: 0x2a2d31, roughness: 0.6, metalness: 0.7 }));
    const faceMats = new Map<string, THREE.MeshStandardMaterial>();
    const faceMat = (style: FaceStyle, units: number) => {
      const k = `${style}|${units}`;
      if (!faceMats.has(k)) faceMats.set(k, track(new THREE.MeshStandardMaterial({ map: faceTexture(style, units, aniso), roughness: 0.5, metalness: 0.3 })));
      return faceMats.get(k)!;
    };

    const pickables: THREE.Object3D[] = [];
    const bodies = new Map<object, THREE.Mesh>();
    const lights: Array<{ mesh: THREE.Mesh; device: SceneDevice }> = [];
    const overlays: Array<{ mesh: THREE.Mesh; device: SceneDevice }> = [];
    const tags = new Map<string, { sprite: THREE.Sprite; name: string }>();

    const box = (w: number, h: number, d: number, mat: THREE.Material | THREE.Material[], x: number, y: number, z: number, parent: THREE.Object3D) => {
      const m = new THREE.Mesh(track(new THREE.BoxGeometry(w, h, d)), mat);
      m.position.set(x, y, z);
      parent.add(m);
      return m;
    };

    const rowGroups: THREE.Group[] = [];
    const rowZ: number[] = [];
    rowList.forEach((row, ri) => {
      // First row (R1) nearest the camera, the others behind it
      const z = totalD / 2 - RACK_D / 2 - ri * (RACK_D + AISLE);
      const rowGroup = new THREE.Group();
      world.add(rowGroup);
      rowGroups.push(rowGroup);
      rowZ.push(z);
      row.forEach((rack, ci) => {
        const x = ci * (RACK_W + GAP) - totalW / 2 + RACK_W / 2;
        const h = rack.heightU * U + PLINTH + 0.1;
        const g = new THREE.Group();
        g.position.set(x, 0, z);

        // Frame: four posts, top cap, plinth; green side panels; dark back
        const post = 0.035;
        for (const px of [-RACK_W / 2 + post / 2, RACK_W / 2 - post / 2]) for (const pz of [-RACK_D / 2 + post / 2, RACK_D / 2 - post / 2]) box(post, h, post, steel, px, h / 2, pz, g);
        box(RACK_W, 0.045, RACK_D, steel, 0, h - 0.0225, 0, g);
        box(RACK_W, PLINTH, RACK_D, steel, 0, PLINTH / 2, 0, g);
        for (const sx of [-1, 1]) box(0.008, h - 0.12, RACK_D - post * 2, panel, sx * (RACK_W / 2 - 0.012), h / 2, 0, g);
        box(RACK_W - 0.04, h - 0.12, 0.01, backPanel, 0, h / 2, -RACK_D / 2 + 0.03, g);
        // Front 19" mounting rails with square holes, one hole set per U
        const railMat = track(new THREE.MeshStandardMaterial({ map: railTex.clone(), roughness: 0.6, metalness: 0.6 }));
        railMat.map!.repeat.set(1, rack.heightU);
        railMat.map!.needsUpdate = true;
        track(railMat.map!);
        for (const sx of [-1, 1]) box(0.018, rack.heightU * U, 0.012, railMat, sx * (MOUNT_W / 2 + 0.006), PLINTH + (rack.heightU * U) / 2, FRONT_Z + 0.004, g);

        const tagTex = track(rackTag(rack.name));
        const tag = new THREE.Sprite(track(new THREE.SpriteMaterial({ map: tagTex, depthWrite: false })));
        tag.scale.set(0.36, 0.158, 1);
        tag.position.set(0, h + 0.12, RACK_D / 2 - 0.05);
        g.add(tag);
        tags.set(rack.name, { sprite: tag, name: rack.name });

        for (const d of rack.devices) {
          const units = Math.max(1, Math.min(d.units, rack.heightU - d.bottom + 1));
          const bh = units * U - 0.002;
          const y = PLINTH + (d.bottom - 1) * U + bh / 2 + 0.001;
          const style: FaceStyle = d.nodes?.length ? 'blank' : faceStyle(d.model ?? '', d.type ?? '');
          // Body: the front face carries the maker-style texture (+z is the 5th material)
          const front = faceMat(style, units);
          const body = box(MOUNT_W - 0.002, bh, DEVICE_D, [deviceSide, deviceSide, deviceSide, deviceSide, front, deviceSide], 0, y, FRONT_Z - DEVICE_D / 2, g);
          body.userData = { device: d, rack: rack.name };
          pickables.push(body);
          bodies.set(body.userData, body);
          // A chassis: one sled per slot across its front, each with its own light, opening its own node
          if (d.nodes?.length) {
            const slots = Math.max(d.nodes.length, ...d.nodes.map((n) => Number(n.slot) || 0));
            const rows = units >= 2 ? 2 : 1;
            const cols = Math.ceil(slots / rows);
            const sw = (MOUNT_W - 0.05) / cols;
            const sh = (bh - 0.01) / rows;
            const bySlot = new Map(d.nodes.map((n, i) => [Number(n.slot) || i + 1, n]));
            for (let k = 1; k <= slots; k++) {
              const n = bySlot.get(k);
              const col = (k - 1) % cols;
              const rowIx = Math.floor((k - 1) / cols);
              const sx = -MOUNT_W / 2 + 0.03 + sw * (col + 0.5);
              const sy = y + bh / 2 - 0.005 - sh * (rowIx + 0.5);
              const sled = box(sw - 0.004, sh - 0.004, 0.006, [deviceSide, deviceSide, deviceSide, deviceSide, faceMat(n ? 'sled' : 'blank', 1), deviceSide], sx, sy, FRONT_Z + 0.003, g);
              if (!n) continue;
              sled.userData = { device: n, rack: rack.name };
              pickables.push(sled);
              bodies.set(sled.userData, sled);
              const nodeLed = box(0.007, 0.007, 0.004, track(new THREE.MeshStandardMaterial({ color: 0x000000, emissive: colorFor(n, 'status', maxW), emissiveIntensity: 2.2 })), sx - sw / 2 + 0.012, sy + sh / 2 - 0.01, FRONT_Z + 0.008, g);
              nodeLed.userData = sled.userData;
              pickables.push(nodeLed);
              lights.push({ mesh: nodeLed, device: n });
              const nodeTint = box(sw - 0.008, sh - 0.008, 0.002, track(new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.38, depthWrite: false })), sx, sy, FRONT_Z + 0.0075, g);
              nodeTint.visible = false;
              nodeTint.userData = sled.userData;
              overlays.push({ mesh: nodeTint, device: n });
            }
          }
          // Status light near the left ear and a thin strip on the ear itself
          const ledMat = track(new THREE.MeshStandardMaterial({ color: 0x000000, emissive: colorFor(d, 'status', maxW), emissiveIntensity: 2.2 }));
          const led = box(0.008, 0.008, 0.004, ledMat, -MOUNT_W / 2 + 0.034, y + bh / 2 - 0.012, FRONT_Z + 0.003, g);
          const strip = box(0.006, Math.max(0.01, bh - 0.012), 0.004, ledMat, -MOUNT_W / 2 + 0.006, y, FRONT_Z + 0.003, g);
          led.userData = strip.userData = body.userData;
          pickables.push(led, strip);
          lights.push({ mesh: led, device: d });
          // Heat-map tint over the face, shown only in the temperature and power views
          const tint = box(MOUNT_W - 0.03, bh - 0.004, 0.002, track(new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.38, depthWrite: false })), 0.01, y, FRONT_Z + 0.002, g);
          tint.visible = false;
          tint.userData = body.userData;
          overlays.push({ mesh: tint, device: d });
          if (d.conflict) {
            const warn = new THREE.LineSegments(track(new THREE.EdgesGeometry(body.geometry)), track(new THREE.LineBasicMaterial({ color: 0xff3b5c })));
            warn.position.copy(body.position);
            g.add(warn);
          }
        }
        rowGroup.add(g);
      });
    });

    recolor.current = () => {
      const m = modeRef.current;
      for (const { mesh, device } of lights) (mesh.material as THREE.MeshStandardMaterial).emissive = colorFor(device, m, maxW);
      for (const { mesh, device } of overlays) {
        mesh.visible = m !== 'status';
        if (mesh.visible) (mesh.material as THREE.MeshBasicMaterial).color = colorFor(device, m, maxW);
      }
    };
    recolor.current();

    // Camera: straight at the front of the room, like standing in the cold aisle, just fitting every rack
    const vFov = (camera.fov * Math.PI) / 180;
    const hFov = 2 * Math.atan(Math.tan(vFov / 2) * camera.aspect);
    const fitW = (totalW / 2 + 0.3) / Math.tan(hFov / 2);
    const fitH = (tallest / 2 + 0.35) / Math.tan(vFov / 2);
    const fit = Math.max(2.4, fitW, fitH);
    const dist = fit + totalD / 2;
    const controls = new OrbitControls(camera, renderer.domElement);
    // In front of one row, like standing in its cold aisle (rows in front of it hidden), or all rows from above
    applyFocus.current = () => {
      const f = Math.min(focusRef.current, rowList.length - 1);
      rowGroups.forEach((g, ri) => (g.visible = f < 0 || ri >= f));
      if (f < 0) {
        camera.position.set(0, tallest * 0.55 + totalD * 0.75, dist + totalD * 0.35);
        controls.target.set(0, tallest * 0.48, 0);
      } else {
        camera.position.set(0, tallest * 0.55, rowZ[f] + RACK_D / 2 + fit);
        controls.target.set(0, tallest * 0.48, rowZ[f]);
      }
      controls.update();
    };
    applyFocus.current();
    controls.enableDamping = true;
    // The page scrolls normally; Ctrl / ⌘ + scroll zooms the room
    controls.enableZoom = false;
    const zoomKey = (e: KeyboardEvent) => (controls.enableZoom = e.ctrlKey || e.metaKey);
    window.addEventListener('keydown', zoomKey);
    window.addEventListener('keyup', zoomKey);
    controls.maxPolarAngle = Math.PI * 0.495;
    controls.minDistance = 0.6;
    controls.maxDistance = dist * 2.5;

    let composer: EffectComposer | null = null;
    if (!lite) {
      composer = new EffectComposer(renderer);
      composer.addPass(new RenderPass(world, camera));
      // Only the small status lights are bright enough to glow
      composer.addPass(new UnrealBloomPass(new THREE.Vector2(width, height), 0.55, 0.3, 0.92));
    }

    // Hover outline, click to open
    const outline = new THREE.LineSegments(track(new THREE.EdgesGeometry(track(new THREE.BoxGeometry(1, 1, 1)))), track(new THREE.LineBasicMaterial({ color: 0x3b82f6 })));
    outline.visible = false;
    world.add(outline);
    const ray = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    let activeTag: string | null = null;
    const setTag = (name: string | null) => {
      if (name === activeTag) return;
      for (const n of [activeTag, name]) {
        const t = n ? tags.get(n) : undefined;
        if (!t) continue;
        const mat = t.sprite.material as THREE.SpriteMaterial;
        mat.map?.dispose();
        mat.map = rackTag(t.name, n === name);
        mat.needsUpdate = true;
      }
      activeTag = name;
    };
    const pick = (e: PointerEvent) => {
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.set(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
      ray.setFromCamera(pointer, camera);
      const shown = (o: THREE.Object3D | null): boolean => !o || (o.visible && shown(o.parent));
      return { hit: ray.intersectObjects(pickables, false).find((i) => shown(i.object))?.object as THREE.Mesh | undefined, rect };
    };
    const onMove = (e: PointerEvent) => {
      const { hit, rect } = pick(e);
      renderer.domElement.style.cursor = hit ? 'pointer' : 'grab';
      if (hit) {
        const b = new THREE.Box3().setFromObject(bodies.get(hit.userData) ?? hit);
        b.getCenter(outline.position);
        b.getSize(outline.scale).addScalar(0.006);
        outline.visible = true;
        setTag(hit.userData.rack);
        setHover({ d: hit.userData.device, rack: hit.userData.rack, x: e.clientX - rect.left, y: e.clientY - rect.top });
      } else {
        outline.visible = false;
        setTag(null);
        setHover(null);
      }
    };
    let downAt = { x: 0, y: 0 };
    const onDown = (e: PointerEvent) => (downAt = { x: e.clientX, y: e.clientY });
    const onUp = (e: PointerEvent) => {
      if (Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) > 5) return; // a drag, not a click
      const { hit } = pick(e);
      if (hit) router.push(`/assets/${(hit.userData.device as SceneDevice).id}`);
    };
    const onLeave = () => {
      outline.visible = false;
      setTag(null);
      setHover(null);
    };
    renderer.domElement.addEventListener('pointermove', onMove);
    renderer.domElement.addEventListener('pointerdown', onDown);
    renderer.domElement.addEventListener('pointerup', onUp);
    renderer.domElement.addEventListener('pointerleave', onLeave);

    const resize = new ResizeObserver(() => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
      composer?.setSize(w, h);
    });
    resize.observe(el);

    // Critical servers blink
    let raf = 0;
    const clock = new THREE.Clock();
    const loop = () => {
      const t = clock.getElapsedTime();
      for (const { mesh, device } of lights) {
        const m = mesh.material as THREE.MeshStandardMaterial;
        m.emissiveIntensity = modeRef.current === 'status' && device.status === 'CRITICAL' ? 1.4 + Math.sin(t * 5) * 1.2 : 2.2;
      }
      controls.update();
      if (composer) composer.render();
      else renderer.render(world, camera);
      raf = requestAnimationFrame(loop);
    };
    loop();

    return () => {
      cancelAnimationFrame(raf);
      resize.disconnect();
      controls.dispose();
      window.removeEventListener('keydown', zoomKey);
      window.removeEventListener('keyup', zoomKey);
      renderer.domElement.removeEventListener('pointermove', onMove);
      renderer.domElement.removeEventListener('pointerdown', onDown);
      renderer.domElement.removeEventListener('pointerup', onUp);
      renderer.domElement.removeEventListener('pointerleave', onLeave);
      for (const t of tags.values()) (t.sprite.material as THREE.SpriteMaterial).map?.dispose();
      for (const d of disposables) d.dispose();
      disposeFaces();
      envMap.dispose();
      pmrem.dispose();
      composer?.dispose();
      renderer.dispose();
      renderer.domElement.remove();
    };
  }, [scene, router]);

  const unplaced = scene.racks.reduce((s, r) => s + r.unplaced.length, 0);

  return (
    <div className={cn('relative overflow-hidden rounded-xl border border-border bg-black', className)}>
      <div ref={host} className="absolute inset-0" />
      {/* Controls and legend */}
      <div className="pointer-events-none absolute inset-x-0 top-0 flex flex-wrap items-start justify-between gap-3 p-4">
        <div className="pointer-events-auto flex gap-1 rounded-lg border border-white/15 bg-black/60 p-1 backdrop-blur" role="tablist" aria-label="Colour servers by">
          {(
            [
              ['status', 'Status'],
              ['temperature', 'Intake temperature'],
              ['power', 'Power'],
            ] as const
          ).map(([k, l]) => (
            <button key={k} role="tab" aria-selected={mode === k} onClick={() => setMode(k)} className={cn('rounded-md px-3 py-1.5 text-xs', mode === k ? 'bg-white/15 text-white' : 'text-white/60 hover:text-white')}>
              {l}
            </button>
          ))}
        </div>
        {rowNames.length > 1 && (
          <div className="pointer-events-auto flex gap-1 rounded-lg border border-white/15 bg-black/60 p-1 backdrop-blur" role="tablist" aria-label="Stand in front of row">
            {rowNames.map((n, i) => (
              <button key={n + i} role="tab" aria-selected={focus === i} onClick={() => setFocus(i)} className={cn('rounded-md px-3 py-1.5 text-xs', focus === i ? 'bg-white/15 text-white' : 'text-white/60 hover:text-white')}>
                {n}
              </button>
            ))}
            <button role="tab" aria-selected={focus === -1} onClick={() => setFocus(-1)} className={cn('rounded-md px-3 py-1.5 text-xs', focus === -1 ? 'bg-white/15 text-white' : 'text-white/60 hover:text-white')}>
              All
            </button>
          </div>
        )}
        <div className="rounded-lg border border-white/15 bg-black/60 px-3 py-2 text-[11px] text-white/80 backdrop-blur">
          {mode === 'status' ? (
            <span className="flex flex-wrap gap-3">
              {Object.entries({ Online: STATUS_COLOR.ONLINE, Degraded: STATUS_COLOR.DEGRADED, Critical: STATUS_COLOR.CRITICAL, Offline: STATUS_COLOR.OFFLINE, Maintenance: STATUS_COLOR.MAINTENANCE }).map(([n, c]) => (
                <span key={n} className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full" style={{ background: c, boxShadow: `0 0 6px ${c}` }} /> {n}
                </span>
              ))}
            </span>
          ) : (
            <span className="flex items-center gap-2">
              {mode === 'temperature' ? '18 °C' : 'low'}
              <span className="h-2 w-28 rounded-full" style={{ background: 'linear-gradient(90deg, hsl(223 95% 55%), hsl(120 95% 50%), hsl(45 95% 55%), hsl(0 95% 55%))' }} />
              {mode === 'temperature' ? '35 °C' : 'high'} · grey = no reading
            </span>
          )}
        </div>
      </div>
      <p className="pointer-events-none absolute bottom-3 left-4 rounded bg-black/50 px-2 py-0.5 text-[11px] text-white/60">
        Drag to look around · Ctrl + scroll to zoom · click a server to open it{unplaced ? ` · ${unplaced} server${unplaced === 1 ? '' : 's'} without a U position not shown` : ''}
      </p>
      {hover && (
        <div className="pointer-events-none absolute z-10 min-w-[200px] rounded-lg border border-cyan-400/30 bg-slate-950/90 px-3 py-2 text-xs shadow-[0_0_20px_-4px_hsl(var(--neon-cyan)/0.6)] backdrop-blur" style={{ left: Math.min(hover.x + 14, (host.current?.clientWidth ?? 600) - 220), top: hover.y + 14 }}>
          <p className="font-semibold text-cyan-50">{hover.d.hostname}</p>
          <p className="text-cyan-100/60">
            Rack {hover.rack}
            {(hover.d as { slot?: string | null }).slot ? ` · slot ${(hover.d as { slot?: string | null }).slot}` : ''}
            {hover.d.nodes?.length ? ` · ${hover.d.nodes.length} nodes` : ''}
            {hover.d.bottom ? ` · U${hover.d.bottom}${(hover.d.units ?? 1) > 1 ? `–${hover.d.bottom + (hover.d.units ?? 1) - 1}` : ''}` : ''}
          </p>
          {hover.d.model && <p className="text-cyan-100/60">{hover.d.model}</p>}
          <p className="mt-1 flex gap-3">
            <span style={{ color: STATUS_COLOR[hover.d.status] ?? STATUS_COLOR.UNKNOWN }}>{hover.d.status.toLowerCase()}</span>
            {hover.d.powerW != null && <span className="text-amber-300">{Math.round(hover.d.powerW)} W</span>}
            {hover.d.inletC != null && <span className="text-sky-300">{hover.d.inletC} °C in</span>}
          </p>
          {hover.d.customer && <p className="text-cyan-100/60">Customer: {hover.d.customer}</p>}
        </div>
      )}
    </div>
  );
}
