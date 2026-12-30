import * as THREE from 'three';

/**
 * Front panels of servers, switches and the raised floor, drawn on canvases so the 3D room looks like a real
 * data center without image files. One texture per look and height, shared by every device that uses it.
 */

export type FaceStyle = 'hpe' | 'dell' | 'supermicro' | 'gpu' | 'lenovo' | 'dgx' | 'switch' | 'generic' | 'sled' | 'blank';

export function faceStyle(model: string, type: string): FaceStyle {
  const m = model.toLowerCase();
  if (/switch|router|firewall/.test(type.toLowerCase()) || /arista|cisco|juniper|tp-?link|fortinet|mikrotik|dcs-/.test(m)) return 'switch';
  if (/dgx|hgx/.test(m)) return 'dgx';
  if (/hpe|proliant|\bhp\b|\bdl\s?\d/.test(m)) return 'hpe';
  if (/dell|poweredge|\br\d{3,4}\b/.test(m)) return 'dell';
  if (/lenovo|thinksystem|\bsr\d{3}/.test(m)) return 'lenovo';
  if (/gigabyte|giga computing|asrock|gpu|rtx|a100|h100|l40|\bl4\b/.test(m)) return 'gpu';
  if (/supermicro|super micro|inspur|hexa/.test(m)) return 'supermicro';
  return 'generic';
}

const PX_PER_U = 48;
const FACE_W = 576; // a 19" face is about 12 U wide

/** Small deterministic random numbers, so a texture looks the same on every load. */
function rand(seed: number) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

function metal(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, top: string, bottom: string) {
  const g = ctx.createLinearGradient(0, y, 0, y + h);
  g.addColorStop(0, top);
  g.addColorStop(0.5, bottom);
  g.addColorStop(1, top);
  ctx.fillStyle = g;
  ctx.fillRect(x, y, w, h);
}

function ears(ctx: CanvasRenderingContext2D, h: number, color: string) {
  for (const x of [0, FACE_W - 22]) {
    ctx.fillStyle = color;
    ctx.fillRect(x, 0, 22, h);
    ctx.fillStyle = '#0b0c0e';
    for (let y = 10; y < h; y += PX_PER_U) {
      ctx.beginPath();
      ctx.arc(x + 11, y + 4, 3.2, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

/** Hot-swap drive bays: rows x cols of trays, each with a tiny activity light. */
function bays(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, cols: number, rows: number, tray: string, r: () => number, vertical = true) {
  const bw = w / cols;
  const bh = h / rows;
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const bx = x + i * bw + 1.5;
      const by = y + j * bh + 1.5;
      const empty = r() < 0.12;
      ctx.fillStyle = empty ? '#1a1c1f' : tray;
      ctx.fillRect(bx, by, bw - 3, bh - 3);
      if (empty) continue;
      ctx.fillStyle = 'rgba(0,0,0,0.45)';
      if (vertical) for (let k = by + 6; k < by + bh - 8; k += 4) ctx.fillRect(bx + 3, k, bw - 9, 1.5);
      else for (let k = bx + 6; k < bx + bw - 12; k += 4) ctx.fillRect(k, by + 3, 1.5, bh - 9);
      ctx.fillStyle = r() < 0.85 ? '#3ddc5a' : '#f0a020';
      ctx.fillRect(vertical ? bx + bw - 7 : bx + bw - 9, vertical ? by + bh - 7 : by + 3, 3, 3);
    }
  }
}

function honeycomb(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, back: string, hole: string, size = 5) {
  ctx.fillStyle = back;
  ctx.fillRect(x, y, w, h);
  ctx.fillStyle = hole;
  const dx = size * 1.8;
  const dy = size * 1.55;
  for (let row = 0, yy = y + size; yy < y + h - size / 2; row++, yy += dy) {
    for (let xx = x + size + (row % 2 ? dx / 2 : 0); xx < x + w - size / 2; xx += dx) {
      ctx.beginPath();
      for (let k = 0; k < 6; k++) {
        const a = (Math.PI / 3) * k + Math.PI / 6;
        const px = xx + Math.cos(a) * size * 0.72;
        const py = yy + Math.sin(a) * size * 0.72;
        if (k) ctx.lineTo(px, py);
        else ctx.moveTo(px, py);
      }
      ctx.fill();
    }
  }
}

function fan(ctx: CanvasRenderingContext2D, cx: number, cy: number, rad: number) {
  ctx.fillStyle = '#101113';
  ctx.beginPath();
  ctx.arc(cx, cy, rad, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = '#3a3d42';
  ctx.lineWidth = 2;
  for (let k = 1; k <= 3; k++) {
    ctx.beginPath();
    ctx.arc(cx, cy, (rad * k) / 3.3, 0, Math.PI * 2);
    ctx.stroke();
  }
  for (let k = 0; k < 4; k++) {
    const a = (Math.PI / 2) * k + Math.PI / 4;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(a) * rad, cy + Math.sin(a) * rad);
    ctx.stroke();
  }
}

function drawFace(ctx: CanvasRenderingContext2D, style: FaceStyle, units: number, seed: number) {
  const h = units * PX_PER_U;
  const r = rand(seed);
  const inner = { x: 24, y: 3, w: FACE_W - 48, h: h - 6 };
  switch (style) {
    case 'hpe': {
      metal(ctx, 0, 0, FACE_W, h, '#3a3e43', '#24272b');
      ears(ctx, h, '#2c3034');
      // Small form factor bays on the left two thirds, honeycomb on the right
      bays(ctx, inner.x + 4, inner.y + 2, inner.w * 0.62, inner.h - 4, units > 1 ? 12 : 8, units > 1 ? 2 : 1, '#4a4f55', r);
      honeycomb(ctx, inner.x + inner.w * 0.66, inner.y + 2, inner.w * 0.32, inner.h - 4, '#1b1d20', '#0a0b0c', 4);
      ctx.fillStyle = '#01a982'; // the green pull tab
      ctx.fillRect(inner.x + inner.w * 0.64, inner.y + 4, 6, Math.min(26, inner.h - 8));
      break;
    }
    case 'dell': {
      metal(ctx, 0, 0, FACE_W, h, '#1d1f22', '#0f1012');
      ears(ctx, h, '#1a1b1e');
      bays(ctx, inner.x + 4, inner.y + 2, inner.w - 8, inner.h - 4, units > 1 ? 12 : 10, units > 1 ? 2 : 1, '#2b2e33', r);
      // Silver bezel band with a round badge in the middle
      ctx.fillStyle = 'rgba(190,196,204,0.55)';
      ctx.fillRect(inner.x + inner.w * 0.34, inner.y + inner.h / 2 - 3, inner.w * 0.32, 6);
      ctx.fillStyle = '#c9ced6';
      ctx.beginPath();
      ctx.arc(FACE_W / 2, inner.y + inner.h / 2, Math.min(9, inner.h / 3), 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    case 'lenovo': {
      metal(ctx, 0, 0, FACE_W, h, '#202225', '#121315');
      ears(ctx, h, '#1a1b1e');
      bays(ctx, inner.x + 4, inner.y + 2, inner.w * 0.7, inner.h - 4, units > 1 ? 10 : 8, units > 1 ? 2 : 1, '#30343a', r);
      honeycomb(ctx, inner.x + inner.w * 0.73, inner.y + 2, inner.w * 0.25, inner.h - 4, '#16171a', '#08090a', 4);
      ctx.fillStyle = '#e2231a';
      ctx.fillRect(inner.x + 2, inner.y + inner.h - 4, inner.w * 0.18, 3);
      break;
    }
    case 'supermicro': {
      metal(ctx, 0, 0, FACE_W, h, '#b9bec4', '#8e949b');
      ears(ctx, h, '#7d838a');
      // Large-form-factor trays, laid sideways, four across
      bays(ctx, inner.x + 4, inner.y + 3, inner.w * 0.86, inner.h - 6, 4, Math.max(1, units), '#5c6269', r, false);
      ctx.fillStyle = '#2d3136';
      ctx.fillRect(inner.x + inner.w * 0.88, inner.y + 4, inner.w * 0.1, inner.h - 8);
      break;
    }
    case 'gpu': {
      metal(ctx, 0, 0, FACE_W, h, '#26282c', '#141518');
      ears(ctx, h, '#1c1d20');
      if (units >= 2) {
        honeycomb(ctx, inner.x, inner.y, inner.w, inner.h, '#1a1b1e', '#060607', 5);
        const n = Math.min(4, units);
        const rad = Math.min(inner.h * 0.38, inner.w / (n * 2.6));
        for (let k = 0; k < n; k++) fan(ctx, inner.x + (inner.w * (k + 0.5)) / n, inner.y + inner.h * 0.5, rad);
        bays(ctx, inner.x + 6, inner.y + inner.h - 16, inner.w * 0.4, 12, 8, 1, '#3a3e44', r);
      } else {
        bays(ctx, inner.x + 4, inner.y + 2, inner.w * 0.5, inner.h - 4, 4, 1, '#3a3e44', r, false);
        honeycomb(ctx, inner.x + inner.w * 0.53, inner.y + 2, inner.w * 0.45, inner.h - 4, '#1a1b1e', '#060607', 4);
      }
      break;
    }
    case 'dgx': {
      metal(ctx, 0, 0, FACE_W, h, '#2a2a26', '#151512');
      ears(ctx, h, '#1d1d1a');
      honeycomb(ctx, inner.x, inner.y, inner.w, inner.h * 0.8, '#8a7a4c', '#2a2416', 6);
      ctx.fillStyle = '#76b900'; // NVIDIA green line
      ctx.fillRect(inner.x, inner.y + inner.h * 0.83, inner.w, 4);
      bays(ctx, inner.x + inner.w * 0.3, inner.y + inner.h * 0.87, inner.w * 0.4, inner.h * 0.12, 8, 1, '#3a3a34', r);
      break;
    }
    case 'switch': {
      metal(ctx, 0, 0, FACE_W, h, '#1d1f23', '#101114');
      ears(ctx, h, '#17181b');
      const rows = 2;
      const cols = 24;
      const pw = (inner.w * 0.82) / cols;
      const ph = (inner.h - 8) / rows;
      for (let j = 0; j < rows; j++) {
        for (let i = 0; i < cols; i++) {
          const x = inner.x + 4 + i * pw + (i >= 12 ? 6 : 0);
          const y = inner.y + 4 + j * ph;
          ctx.fillStyle = '#050506';
          ctx.fillRect(x + 1, y + 1, pw - 3, ph - 3);
          ctx.fillStyle = r() < 0.6 ? '#3ddc5a' : '#2a2c2f';
          ctx.fillRect(x + 2, y + 2, 2, 2);
        }
      }
      ctx.fillStyle = '#2b2e33';
      ctx.fillRect(inner.x + inner.w * 0.86, inner.y + 4, inner.w * 0.12, inner.h - 8);
      break;
    }
    case 'sled': {
      // One node of a multi-node chassis: drive trays on top, a pull handle and vents below
      metal(ctx, 0, 0, FACE_W, h, '#a9aeb5', '#7f858c');
      bays(ctx, 30, 4, FACE_W - 60, h * 0.5, 3, 1, '#565c63', r, false);
      honeycomb(ctx, 30, h * 0.58, FACE_W * 0.6, h * 0.36, '#3a3e43', '#16181a', 5);
      ctx.fillStyle = '#2a2d31';
      ctx.fillRect(FACE_W * 0.72, h * 0.62, FACE_W * 0.22, h * 0.26);
      break;
    }
    case 'blank': {
      // An empty enclosure front (chassis frame or an empty slot)
      metal(ctx, 0, 0, FACE_W, h, '#2e3135', '#1c1e21');
      ears(ctx, h, '#26282c');
      ctx.fillStyle = 'rgba(0,0,0,0.35)';
      for (let x = 40; x < FACE_W - 40; x += 14) ctx.fillRect(x, 6, 6, h - 12);
      break;
    }
    default: {
      metal(ctx, 0, 0, FACE_W, h, '#5d6268', '#40444a');
      ears(ctx, h, '#4a4e54');
      bays(ctx, inner.x + 4, inner.y + 2, inner.w * 0.6, inner.h - 4, units > 1 ? 8 : 6, units > 1 ? 2 : 1, '#6c7178', r);
      honeycomb(ctx, inner.x + inner.w * 0.64, inner.y + 2, inner.w * 0.34, inner.h - 4, '#2c2f33', '#141517', 4);
    }
  }
  // A thin shadow line between stacked units
  ctx.fillStyle = 'rgba(0,0,0,0.6)';
  ctx.fillRect(0, h - 1.5, FACE_W, 1.5);
}

const cache = new Map<string, THREE.CanvasTexture>();

/** The front texture for a device of this look and height (shared; disposed with disposeFaces). */
export function faceTexture(style: FaceStyle, units: number, maxAnisotropy: number): THREE.CanvasTexture {
  const u = Math.max(1, Math.min(units, 10));
  const key = `${style}|${u}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const canvas = document.createElement('canvas');
  canvas.width = FACE_W;
  canvas.height = u * PX_PER_U;
  drawFace(canvas.getContext('2d')!, style, u, key.split('').reduce((s, c) => s * 31 + c.charCodeAt(0), 7));
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = maxAnisotropy;
  cache.set(key, tex);
  return tex;
}

export function disposeFaces() {
  for (const t of cache.values()) t.dispose();
  cache.clear();
}

/** Perforated raised-floor tiles (600 mm), for a repeating floor texture. */
export function floorTexture(maxAnisotropy: number): THREE.CanvasTexture {
  const s = 256;
  const canvas = document.createElement('canvas');
  canvas.width = s;
  canvas.height = s;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#9ea3a8';
  ctx.fillRect(0, 0, s, s);
  const g = ctx.createRadialGradient(s / 2, s / 2, 10, s / 2, s / 2, s * 0.7);
  g.addColorStop(0, 'rgba(255,255,255,0.18)');
  g.addColorStop(1, 'rgba(0,0,0,0.12)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, s, s);
  ctx.fillStyle = '#3c4044';
  for (let y = 22; y < s - 18; y += 9) for (let x = 22; x < s - 18; x += 9) ctx.fillRect(x, y, 4, 4);
  ctx.strokeStyle = '#1f2224';
  ctx.lineWidth = 8;
  ctx.strokeRect(0, 0, s, s);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = maxAnisotropy;
  return tex;
}

/** Square-hole rack rail strip, repeated along the height of a rack. */
export function railTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 16;
  canvas.height = 48;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#2a2d31';
  ctx.fillRect(0, 0, 16, 48);
  ctx.fillStyle = '#050506';
  for (const y of [6, 22, 38]) ctx.fillRect(5, y, 6, 6);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

/** The white name tag above a rack (blue when that rack is hovered). */
export function rackTag(text: string, active = false): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 112;
  const ctx = canvas.getContext('2d')!;
  const r = 22;
  ctx.fillStyle = active ? '#2f5ff5' : '#f4f5f7';
  ctx.strokeStyle = active ? '#dbe4ff' : '#c9ccd1';
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.roundRect(6, 6, 244, 100, r);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = active ? '#ffffff' : '#111317';
  ctx.font = `700 ${text.length > 6 ? 44 : 56}px "Segoe UI", Arial, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 128, 60);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
