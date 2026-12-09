/**
 * Generate BETWEEN TAKES 2x6 overlay PNG (600×1800) with transparent photo holes.
 * Cream paper + ink typography + cobalt moon marks + 4-point star.
 * Usage: node scripts/generate-between-takes-overlay.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const W = 600;
const H = 1800;
const CREAM = [243, 238, 228, 255]; // #f3eee4
const INK = [22, 22, 22, 255];
const COBALT = [0, 71, 171, 255];
const CLEAR = [0, 0, 0, 0];

const SLOTS = [
  { x: 28, y: 100, w: 524, h: 500 },
  { x: 28, y: 620, w: 524, h: 500 },
  { x: 28, y: 1140, w: 524, h: 500 },
];

const buf = Buffer.alloc(W * H * 4);
for (let i = 0; i < W * H; i++) {
  buf[i * 4] = CREAM[0];
  buf[i * 4 + 1] = CREAM[1];
  buf[i * 4 + 2] = CREAM[2];
  buf[i * 4 + 3] = CREAM[3];
}

function setPx(x, y, rgba) {
  if (x < 0 || y < 0 || x >= W || y >= H) return;
  const i = (y * W + x) * 4;
  buf[i] = rgba[0];
  buf[i + 1] = rgba[1];
  buf[i + 2] = rgba[2];
  buf[i + 3] = rgba[3];
}

function fillRect(x0, y0, w, h, rgba) {
  const x1 = Math.min(W, Math.floor(x0 + w));
  const y1 = Math.min(H, Math.floor(y0 + h));
  for (let y = Math.max(0, Math.floor(y0)); y < y1; y++) {
    for (let x = Math.max(0, Math.floor(x0)); x < x1; x++) setPx(x, y, rgba);
  }
}

function fillCircle(cx, cy, r, rgba, clipFn) {
  const r2 = r * r;
  for (let y = Math.floor(cy - r); y <= Math.ceil(cy + r); y++) {
    for (let x = Math.floor(cx - r); x <= Math.ceil(cx + r); x++) {
      const dx = x - cx;
      const dy = y - cy;
      if (dx * dx + dy * dy > r2) continue;
      if (clipFn && !clipFn(x, y, dx, dy)) continue;
      setPx(x, y, rgba);
    }
  }
}

function drawStar(cx, cy, outerR, rgba) {
  // Simple 4-point diamond star
  const pts = [];
  for (let i = 0; i < 8; i++) {
    const ang = (Math.PI / 4) * i - Math.PI / 2;
    const r = i % 2 === 0 ? outerR : outerR * 0.38;
    pts.push([cx + Math.cos(ang) * r, cy + Math.sin(ang) * r]);
  }
  // Rasterize via scanline bounding box
  const minX = Math.floor(Math.min(...pts.map((p) => p[0])));
  const maxX = Math.ceil(Math.max(...pts.map((p) => p[0])));
  const minY = Math.floor(Math.min(...pts.map((p) => p[1])));
  const maxY = Math.ceil(Math.max(...pts.map((p) => p[1])));
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      if (pointInPoly(x + 0.5, y + 0.5, pts)) setPx(x, y, rgba);
    }
  }
}

function pointInPoly(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0];
    const yi = pts[i][1];
    const xj = pts[j][0];
    const yj = pts[j][1];
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 0.00001) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/** Tiny 5×7 bitmap font (uppercase A–Z, 0–9, space, &). */
const GLYPHS = {
  ' ': [],
  '&': [
    [1, 0],
    [2, 0],
    [0, 1],
    [3, 1],
    [0, 2],
    [2, 2],
    [1, 3],
    [0, 4],
    [2, 4],
    [0, 5],
    [3, 5],
    [1, 6],
    [2, 6],
    [4, 6],
  ],
  A: [
    [1, 0],
    [2, 0],
    [0, 1],
    [3, 1],
    [0, 2],
    [3, 2],
    [0, 3],
    [1, 3],
    [2, 3],
    [3, 3],
    [0, 4],
    [3, 4],
    [0, 5],
    [3, 5],
    [0, 6],
    [3, 6],
  ],
  B: [
    [0, 0],
    [1, 0],
    [2, 0],
    [0, 1],
    [3, 1],
    [0, 2],
    [3, 2],
    [0, 3],
    [1, 3],
    [2, 3],
    [0, 4],
    [3, 4],
    [0, 5],
    [3, 5],
    [0, 6],
    [1, 6],
    [2, 6],
  ],
  C: [
    [1, 0],
    [2, 0],
    [3, 0],
    [0, 1],
    [0, 2],
    [0, 3],
    [0, 4],
    [0, 5],
    [1, 6],
    [2, 6],
    [3, 6],
  ],
  D: [
    [0, 0],
    [1, 0],
    [2, 0],
    [0, 1],
    [3, 1],
    [0, 2],
    [3, 2],
    [0, 3],
    [3, 3],
    [0, 4],
    [3, 4],
    [0, 5],
    [3, 5],
    [0, 6],
    [1, 6],
    [2, 6],
  ],
  E: [
    [0, 0],
    [1, 0],
    [2, 0],
    [3, 0],
    [0, 1],
    [0, 2],
    [0, 3],
    [1, 3],
    [2, 3],
    [0, 4],
    [0, 5],
    [0, 6],
    [1, 6],
    [2, 6],
    [3, 6],
  ],
  F: [
    [0, 0],
    [1, 0],
    [2, 0],
    [3, 0],
    [0, 1],
    [0, 2],
    [0, 3],
    [1, 3],
    [2, 3],
    [0, 4],
    [0, 5],
    [0, 6],
  ],
  G: [
    [1, 0],
    [2, 0],
    [3, 0],
    [0, 1],
    [0, 2],
    [0, 3],
    [2, 3],
    [3, 3],
    [0, 4],
    [3, 4],
    [0, 5],
    [3, 5],
    [1, 6],
    [2, 6],
    [3, 6],
  ],
  H: [
    [0, 0],
    [3, 0],
    [0, 1],
    [3, 1],
    [0, 2],
    [3, 2],
    [0, 3],
    [1, 3],
    [2, 3],
    [3, 3],
    [0, 4],
    [3, 4],
    [0, 5],
    [3, 5],
    [0, 6],
    [3, 6],
  ],
  I: [
    [1, 0],
    [2, 0],
    [1, 1],
    [2, 1],
    [1, 2],
    [2, 2],
    [1, 3],
    [2, 3],
    [1, 4],
    [2, 4],
    [1, 5],
    [2, 5],
    [1, 6],
    [2, 6],
  ],
  K: [
    [0, 0],
    [3, 0],
    [0, 1],
    [2, 1],
    [0, 2],
    [1, 2],
    [0, 3],
    [0, 4],
    [1, 4],
    [0, 5],
    [2, 5],
    [0, 6],
    [3, 6],
  ],
  L: [
    [0, 0],
    [0, 1],
    [0, 2],
    [0, 3],
    [0, 4],
    [0, 5],
    [0, 6],
    [1, 6],
    [2, 6],
    [3, 6],
  ],
  M: [
    [0, 0],
    [4, 0],
    [0, 1],
    [1, 1],
    [3, 1],
    [4, 1],
    [0, 2],
    [2, 2],
    [4, 2],
    [0, 3],
    [4, 3],
    [0, 4],
    [4, 4],
    [0, 5],
    [4, 5],
    [0, 6],
    [4, 6],
  ],
  N: [
    [0, 0],
    [3, 0],
    [0, 1],
    [1, 1],
    [3, 1],
    [0, 2],
    [2, 2],
    [3, 2],
    [0, 3],
    [3, 3],
    [0, 4],
    [3, 4],
    [0, 5],
    [3, 5],
    [0, 6],
    [3, 6],
  ],
  O: [
    [1, 0],
    [2, 0],
    [0, 1],
    [3, 1],
    [0, 2],
    [3, 2],
    [0, 3],
    [3, 3],
    [0, 4],
    [3, 4],
    [0, 5],
    [3, 5],
    [1, 6],
    [2, 6],
  ],
  R: [
    [0, 0],
    [1, 0],
    [2, 0],
    [0, 1],
    [3, 1],
    [0, 2],
    [3, 2],
    [0, 3],
    [1, 3],
    [2, 3],
    [0, 4],
    [1, 4],
    [0, 5],
    [2, 5],
    [0, 6],
    [3, 6],
  ],
  S: [
    [1, 0],
    [2, 0],
    [3, 0],
    [0, 1],
    [0, 2],
    [1, 3],
    [2, 3],
    [3, 4],
    [3, 5],
    [0, 6],
    [1, 6],
    [2, 6],
  ],
  T: [
    [0, 0],
    [1, 0],
    [2, 0],
    [3, 0],
    [4, 0],
    [2, 1],
    [2, 2],
    [2, 3],
    [2, 4],
    [2, 5],
    [2, 6],
  ],
  U: [
    [0, 0],
    [3, 0],
    [0, 1],
    [3, 1],
    [0, 2],
    [3, 2],
    [0, 3],
    [3, 3],
    [0, 4],
    [3, 4],
    [0, 5],
    [3, 5],
    [1, 6],
    [2, 6],
  ],
  V: [
    [0, 0],
    [3, 0],
    [0, 1],
    [3, 1],
    [0, 2],
    [3, 2],
    [0, 3],
    [3, 3],
    [1, 4],
    [2, 4],
    [1, 5],
    [2, 5],
    [1, 6],
  ],
  W: [
    [0, 0],
    [4, 0],
    [0, 1],
    [4, 1],
    [0, 2],
    [4, 2],
    [0, 3],
    [2, 3],
    [4, 3],
    [0, 4],
    [2, 4],
    [4, 4],
    [1, 5],
    [3, 5],
    [1, 6],
    [3, 6],
  ],
  Y: [
    [0, 0],
    [4, 0],
    [0, 1],
    [4, 1],
    [1, 2],
    [3, 2],
    [2, 3],
    [2, 4],
    [2, 5],
    [2, 6],
  ],
  0: [
    [1, 0],
    [2, 0],
    [0, 1],
    [3, 1],
    [0, 2],
    [3, 2],
    [0, 3],
    [3, 3],
    [0, 4],
    [3, 4],
    [0, 5],
    [3, 5],
    [1, 6],
    [2, 6],
  ],
};

function drawText(text, x, y, scale, rgba) {
  let cursor = x;
  for (const ch of text.toUpperCase()) {
    const glyph = GLYPHS[ch] || GLYPHS[' '];
    const width = ch === 'M' || ch === 'W' || ch === 'T' || ch === 'Y' ? 5 : ch === 'I' ? 3 : 4;
    for (const [gx, gy] of glyph) {
      fillRect(cursor + gx * scale, y + gy * scale, scale, scale, rgba);
    }
    cursor += (width + 1) * scale;
  }
  return cursor;
}

// Punch transparent photo holes
for (const s of SLOTS) fillRect(s.x, s.y, s.w, s.h, CLEAR);

// Header title
drawText('BETWEEN TAKES', 28, 42, 3, INK);

// Moon marks — same x for all three (right of slots)
const moonX = 576;
const moonR = 11;
const phases = [
  { cy: 350, kind: 'full' },
  { cy: 870, kind: 'half' },
  { cy: 1390, kind: 'crescent' },
];
for (const p of phases) {
  if (p.kind === 'full') {
    fillCircle(moonX, p.cy, moonR, COBALT);
  } else if (p.kind === 'half') {
    fillCircle(moonX, p.cy, moonR, COBALT, (_x, _y, dx) => dx <= 0);
  } else {
    // Crescent: full disk minus offset disk
    fillCircle(moonX, p.cy, moonR, COBALT);
    fillCircle(moonX + 5, p.cy, moonR * 0.92, CREAM);
  }
}

// Footer
drawText('BETWEEN SUN & MOON COFFEE ROASTERS', 28, 1668, 2, INK);
drawStar(28 + 6, 1728, 7, COBALT);
drawText('KHON KAEN', 48, 1718, 2, INK);

function crc32(bufIn) {
  let c = ~0;
  for (let i = 0; i < bufIn.length; i++) {
    c ^= bufIn[i];
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return ~c >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typeBuf = Buffer.from(type);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

const raw = Buffer.alloc((W * 4 + 1) * H);
for (let y = 0; y < H; y++) {
  raw[y * (W * 4 + 1)] = 0;
  buf.copy(raw, y * (W * 4 + 1) + 1, y * W * 4, (y + 1) * W * 4);
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0);
ihdr.writeUInt32BE(H, 4);
ihdr[8] = 8;
ihdr[9] = 6; // RGBA
ihdr[10] = 0;
ihdr[11] = 0;
ihdr[12] = 0;

const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk('IHDR', ihdr),
  chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);

const outDir = path.join(repoRoot, 'assets', 'frames');
fs.mkdirSync(outDir, { recursive: true });
const outPath = path.join(outDir, 'between-takes-2x6-overlay.png');
fs.writeFileSync(outPath, png);
console.log('Wrote', outPath, `(${(png.length / 1024).toFixed(1)} KB)`);
