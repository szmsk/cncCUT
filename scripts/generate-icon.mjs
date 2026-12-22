/**
 * Generates a multi-resolution Windows ICO (PNG-in-ICO, 16/32/48/256 px)
 * depicting a dark slate metal sheet with a glowing cyan/amber plasma cut path.
 * Uses only Node.js built-in modules (fs, zlib, path).
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const OUTPUT_PATH = path.resolve(__dirname, '../assets/icon.ico');
const SIZES = [16, 32, 48, 256];

// Precompute IEEE 802.3 CRC32 table for PNG chunks
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, crcInput, crcBuf]);
}

function encodePngRgba(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter type None
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0))
  ]);
}

// --- SDF & Shading Helpers in normalized [0, 1] x [0, 1] icon space ---

function clamp01(v) {
  return v < 0 ? 0 : (v > 1 ? 1 : v);
}

function smoothstep(edge0, edge1, x) {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function sdRoundedBox(px, py, cx, cy, hw, hh, r) {
  const dx = Math.abs(px - cx) - hw + r;
  const dy = Math.abs(py - cy) - hh + r;
  const ox = Math.max(dx, 0);
  const oy = Math.max(dy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(dx, dy), 0) - r;
}

function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const h = clamp01((pax * bax + pay * bay) / (bax * bax + bay * bay || 1e-9));
  return Math.hypot(pax - bax * h, pay - bay * h);
}

function blendOver(dst, r, g, b, a) {
  const alpha = clamp01(a);
  const inv = 1 - alpha;
  dst[0] = dst[0] * inv + r * alpha;
  dst[1] = dst[1] * inv + g * alpha;
  dst[2] = dst[2] * inv + b * alpha;
  dst[3] = 1 - (1 - dst[3]) * inv;
}

function addGlow(dst, r, g, b, intensity) {
  const k = clamp01(intensity);
  dst[0] = Math.min(255, dst[0] + r * k);
  dst[1] = Math.min(255, dst[1] + g * k);
  dst[2] = Math.min(255, dst[2] + b * k);
}

function renderIconRgba(size) {
  const buf = Buffer.alloc(size * size * 4);
  const aa = 1.15 / size; // anti-alias half-width in normalized units

  // Mechanical flange/bracket outer contour points (clockwise loop in icon space)
  const poly = [
    [0.24, 0.28],
    [0.64, 0.28],
    [0.76, 0.40],
    [0.76, 0.72],
    [0.24, 0.72]
  ];

  // Lead-in path entering bottom-left corner
  const leadIn = [
    [0.18, 0.62],
    [0.24, 0.64]
  ];

  // Plasma torch active cut point (upper chamfer vertex)
  const torchX = 0.70;
  const torchY = 0.34;

  // Inner mounting hole
  const holeX = 0.44;
  const holeY = 0.52;
  const holeR = 0.105;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size;
      const v = (y + 0.5) / size;
      const px = [0, 0, 0, 0];

      // 1. Dark slate sheet plate with rounded corners
      const dPlate = sdRoundedBox(u, v, 0.5, 0.5, 0.43, 0.43, 0.11);
      if (dPlate < aa) {
        const cov = 1 - smoothstep(-aa, aa, dPlate);
        // Subtle diagonal metallic slate gradient
        const grad = (u * 0.45 + v * 0.55);
        const bgR = 11 + grad * 16;
        const bgG = 17 + grad * 24;
        const bgB = 32 + grad * 30;
        blendOver(px, bgR, bgG, bgB, cov);

        // Subtle technical grid lines on larger sizes
        if (size >= 32) {
          const gridStep = 0.125;
          const gx = Math.abs(((u - 0.5) % gridStep + gridStep) % gridStep - gridStep * 0.5);
          const gy = Math.abs(((v - 0.5) % gridStep + gridStep) % gridStep - gridStep * 0.5);
          const dGrid = Math.min(gx, gy);
          const gridAlpha = (1 - smoothstep(0, 1.2 / size, dGrid)) * 0.14 * cov;
          blendOver(px, 100, 116, 139, gridAlpha);
        }

        // Crisp bevel border inside plate edge
        const dRim = Math.abs(dPlate + 0.015) - 0.008;
        if (dRim < aa) {
          const rimCov = (1 - smoothstep(-aa, aa, dRim)) * 0.75 * cov;
          blendOver(px, 71, 85, 105, rimCov);
        }

        // 2. Distance to plasma cut contour (outer bracket + lead-in + inner hole)
        let dCut = Infinity;
        for (let i = 0; i < poly.length; i++) {
          const a = poly[i];
          const b = poly[(i + 1) % poly.length];
          dCut = Math.min(dCut, sdSegment(u, v, a[0], a[1], b[0], b[1]));
        }
        const dLead = sdSegment(u, v, leadIn[0][0], leadIn[0][1], leadIn[1][0], leadIn[1][1]);
        const dHole = Math.abs(Math.hypot(u - holeX, v - holeY) - holeR);
        const dAllCyan = Math.min(dCut, dHole);

        // Cyan plasma glow halo along cut path
        const glowRadius = 0.085;
        if (dAllCyan < glowRadius) {
          const g = Math.exp(-Math.pow(dAllCyan / 0.026, 1.6)) * 0.65 * cov;
          addGlow(px, 6, 182, 212, g);
        }

        // Amber lead-in & pierce line
        const strokeHalf = Math.max(0.013, 0.9 / size);
        if (dLead < glowRadius) {
          const gLead = Math.exp(-Math.pow(dLead / 0.022, 1.6)) * 0.5 * cov;
          addGlow(px, 245, 158, 11, gLead);
        }
        if (dLead < strokeHalf + aa) {
          const lCov = (1 - smoothstep(strokeHalf - aa, strokeHalf + aa, dLead)) * cov;
          blendOver(px, 245, 158, 11, lCov);
        }

        // Sharp cyan cut line
        if (dAllCyan < strokeHalf + aa) {
          const cCov = (1 - smoothstep(strokeHalf - aa, strokeHalf + aa, dAllCyan)) * cov;
          blendOver(px, 34, 211, 238, cCov);
          // Bright core
          const coreHalf = strokeHalf * 0.42;
          if (dAllCyan < coreHalf + aa) {
            const coreCov = (1 - smoothstep(coreHalf - aa, coreHalf + aa, dAllCyan)) * 0.85 * cov;
            blendOver(px, 207, 250, 254, coreCov);
          }
        }

        // Pierce dot at lead-in start
        const dPierce = Math.hypot(u - leadIn[0][0], v - leadIn[0][1]) - Math.max(0.022, 1.3 / size);
        if (dPierce < aa) {
          const pCov = (1 - smoothstep(-aa, aa, dPierce)) * cov;
          blendOver(px, 251, 191, 36, pCov);
        }

        // 3. Glowing amber/white-hot plasma arc spark at torch position
        const dTorch = Math.hypot(u - torchX, v - torchY);
        if (dTorch < 0.19) {
          const amberHalo = Math.exp(-Math.pow(dTorch / 0.055, 1.45)) * 0.95 * cov;
          addGlow(px, 245, 158, 11, amberHalo);
        }
        const sparkR = Math.max(0.030, 1.5 / size);
        if (dTorch < sparkR + aa) {
          const sCov = (1 - smoothstep(sparkR - aa, sparkR + aa, dTorch)) * cov;
          blendOver(px, 251, 191, 36, sCov);
        }
        const coreR = sparkR * 0.52;
        if (dTorch < coreR + aa) {
          const wCov = (1 - smoothstep(coreR - aa, coreR + aa, dTorch)) * cov;
          blendOver(px, 255, 251, 235, wCov);
        }
      }

      const idx = (y * size + x) * 4;
      buf[idx] = Math.round(Math.min(255, Math.max(0, px[0])));
      buf[idx + 1] = Math.round(Math.min(255, Math.max(0, px[1])));
      buf[idx + 2] = Math.round(Math.min(255, Math.max(0, px[2])));
      buf[idx + 3] = Math.round(Math.min(255, Math.max(0, px[3] * 255)));
    }
  }
  return buf;
}

function buildIco(entries) {
  const count = entries.length;
  const headerSize = 6;
  const dirSize = 16 * count;
  let offset = headerSize + dirSize;

  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: 1 = ICO
  header.writeUInt16LE(count, 4);

  const dirBuffers = [];
  for (const entry of entries) {
    const dir = Buffer.alloc(16);
    dir[0] = entry.size >= 256 ? 0 : entry.size; // bWidth (0 = 256)
    dir[1] = entry.size >= 256 ? 0 : entry.size; // bHeight (0 = 256)
    dir[2] = 0; // bColorCount
    dir[3] = 0; // bReserved
    dir.writeUInt16LE(1, 4); // wPlanes
    dir.writeUInt16LE(32, 6); // wBitCount
    dir.writeUInt32LE(entry.png.length, 8); // dwBytesInRes
    dir.writeUInt32LE(offset, 12); // dwImageOffset
    dirBuffers.push(dir);
    offset += entry.png.length;
  }

  return Buffer.concat([header, ...dirBuffers, ...entries.map((e) => e.png)]);
}

function main() {
  const entries = SIZES.map((size) => {
    const rgba = renderIconRgba(size);
    const png = encodePngRgba(size, size, rgba);
    return { size, png };
  });

  const icoBuffer = buildIco(entries);
  fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
  fs.writeFileSync(OUTPUT_PATH, icoBuffer);
  console.log(`Generated ${OUTPUT_PATH} (${icoBuffer.length} bytes, sizes: ${SIZES.join(', ')} px)`);
}

main();
