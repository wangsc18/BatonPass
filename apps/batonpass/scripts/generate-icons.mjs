#!/usr/bin/env node
/**
 * Zero-dependency icon generator for BatonPass macOS app bundle & menu bar Tray.
 *
 * Generates:
 * - apps/batonpass/src/ui/tray-iconTemplate.png (18x18 pure black + alpha template)
 * - apps/batonpass/src/ui/tray-iconTemplate@2x.png (36x36 Retina template)
 * - apps/batonpass/assets/BatonPass.icns (macOS iconutil bundle from 16..1024px .iconset)
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, '..');
const uiDir = path.join(appRoot, 'src', 'ui');
const assetsDir = path.join(appRoot, 'assets');

// Precomputed CRC32 table for PNG chunks
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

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
  const body = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([lenBuf, body, crcBuf]);
}

function encodeRgbaPng(width, height, rgba) {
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
    raw[y * (stride + 1)] = 0; // filter type None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const compressed = zlib.deflateSync(raw, { level: 9 });

  return Buffer.concat([
    signature,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Signed distance to a regular flat-top hexagon centered at origin with circumradius R. */
function sdHexagon(px, py, r) {
  // Rotate 30 deg for pointy-top hexagon (matches ⬡ emblem)
  const kx = -0.866025404;
  const ky = 0.5;
  const kz = 0.577350269;
  let x = Math.abs(py);
  let y = Math.abs(px);
  const dot = 2 * Math.min(kx * x + ky * y, 0);
  x -= dot * kx;
  y -= dot * ky;
  x -= clamp(x, -kz * r, kz * r);
  y -= r;
  return Math.hypot(x, y) * Math.sign(y);
}

/** Signed distance to a line segment AB. */
function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const denom = bax * bax + bay * bay || 1e-9;
  const h = clamp((pax * bax + pay * bay) / denom, 0, 1);
  return Math.hypot(pax - bax * h, pay - bay * h);
}

/** Signed distance to a rounded squircle box (macOS Big Sur+ icon silhouette, fast exact x^5). */
function sdSuperellipse(px, py, halfSize) {
  const ax = Math.abs(px) / halfSize;
  const ay = Math.abs(py) / halfSize;
  const ax2 = ax * ax;
  const ay2 = ay * ay;
  const sum5 = ax2 * ax2 * ax + ay2 * ay2 * ay;
  const val = Math.pow(sum5, 0.2);
  return (val - 1) * halfSize;
}

function blendOver(dst, sr, sg, sb, sa) {
  const a = clamp(sa, 0, 1);
  if (a <= 0) return dst;
  const inv = 1 - a;
  const outA = a + dst[3] * inv;
  if (outA <= 1e-6) return [0, 0, 0, 0];
  return [
    (sr * a + dst[0] * dst[3] * inv) / outA,
    (sg * a + dst[1] * dst[3] * inv) / outA,
    (sb * a + dst[2] * dst[3] * inv) / outA,
    outA,
  ];
}

/**
 * Renders the macOS monochrome template Tray icon (pure black RGB + crisp alpha):
 * Pointy-top hexagon frame + two opposing handoff arrows inside (baton pass).
 */
function renderTrayTemplatePng(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const sub = 4; // 4x4 supersampling
  const hexR = 0.72;
  const strokeHalf = 0.088;
  const arrowHalf = 0.072;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let alphaAcc = 0;
      for (let sy = 0; sy < sub; sy++) {
        for (let sx = 0; sx < sub; sx++) {
          const u = ((x + (sx + 0.5) / sub) / size) * 2 - 1;
          const v = ((y + (sy + 0.5) / sub) / size) * 2 - 1;

          // Hexagon ring
          const dHexRing = Math.abs(sdHexagon(u, v, hexR)) - strokeHalf;

          // Upper right-pointing baton arrow (Agent -> Human)
          const dTopShaft = sdSegment(u, v, -0.34, -0.17, 0.30, -0.17) - arrowHalf;
          const dTopHead1 = sdSegment(u, v, 0.14, -0.33, 0.32, -0.17) - arrowHalf;
          const dTopHead2 = sdSegment(u, v, 0.14, -0.01, 0.32, -0.17) - arrowHalf;

          // Lower left-pointing baton arrow (Human -> Agent)
          const dBotShaft = sdSegment(u, v, -0.30, 0.17, 0.34, 0.17) - arrowHalf;
          const dBotHead1 = sdSegment(u, v, -0.14, 0.01, -0.32, 0.17) - arrowHalf;
          const dBotHead2 = sdSegment(u, v, -0.14, 0.33, -0.32, 0.17) - arrowHalf;

          const d = Math.min(dHexRing, dTopShaft, dTopHead1, dTopHead2, dBotShaft, dBotHead1, dBotHead2);
          const aa = 1 - smoothstep(-0.025, 0.025, d);
          alphaAcc += aa;
        }
      }
      const alpha = Math.round(clamp(alphaAcc / (sub * sub), 0, 1) * 255);
      const off = (y * size + x) * 4;
      rgba[off] = 0;
      rgba[off + 1] = 0;
      rgba[off + 2] = 0;
      rgba[off + 3] = alpha;
    }
  }
  return encodeRgbaPng(size, size, rgba);
}

/**
 * Renders the full-color macOS BatonPass App Icon:
 * Deep slate-indigo macOS squircle with subtle glass edge, luminous cyan/amber gradient
 * hexagon border, and contrasting cyan (Agent) + amber (Human) handoff baton arrows.
 */
function renderAppIconPng(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const sub = size >= 512 ? 1 : size >= 256 ? 2 : 3;
  const pxScale = 2 / size;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let rAcc = 0;
      let gAcc = 0;
      let bAcc = 0;
      let aAcc = 0;

      for (let sy = 0; sy < sub; sy++) {
        for (let sx = 0; sx < sub; sx++) {
          const u = ((x + (sx + 0.5) / sub) / size) * 2 - 1;
          const v = ((y + (sy + 0.5) / sub) / size) * 2 - 1;

          // macOS squircle sits inside ~82% of icon canvas (Apple HIG optical margin)
          const dBg = sdSuperellipse(u, v, 0.82);
          const bgAlpha = 1 - smoothstep(-pxScale * 1.1, pxScale * 1.1, dBg);
          if (bgAlpha <= 0.001) continue;

          // Deep indigo-slate vertical + radial glow gradient
          const tY = clamp((v + 0.82) / 1.64, 0, 1);
          const distCenter = Math.hypot(u, v + 0.12);
          const glow = Math.exp(-distCenter * distCenter * 2.4) * 0.22;
          let col = [
            clamp(11 + tY * 14 + glow * 32, 0, 255),
            clamp(20 + tY * 16 + glow * 72, 0, 255),
            clamp(44 + tY * 18 + glow * 110, 0, 255),
            bgAlpha,
          ];

          // Subtle glass inner rim along squircle edge
          const rim = (1 - smoothstep(0, 0.035, Math.abs(dBg + 0.015))) * bgAlpha;
          if (rim > 0.001) {
            col = blendOver(col, 148, 197, 255, rim * 0.38);
          }

          // Outer hexagon membrane ring (cyan left/top -> amber right/bottom)
          const dHex = Math.abs(sdHexagon(u, v, 0.52)) - 0.044;
          const hexA = 1 - smoothstep(-pxScale * 1.2, pxScale * 1.2, dHex);
          if (hexA > 0.001) {
            const blendT = clamp((u + v + 1.0) * 0.5, 0, 1);
            const hr = 56 + (245 - 56) * blendT;
            const hg = 189 + (158 - 189) * blendT;
            const hb = 248 + (11 - 248) * blendT;
            col = blendOver(col, hr, hg, hb, hexA * 0.96);
          }

          // Top baton arrow: Cyan (#38bdf8) — Agent handoff
          const aw = 0.042;
          const dTop = Math.min(
            sdSegment(u, v, -0.24, -0.115, 0.21, -0.115) - aw,
            sdSegment(u, v, 0.095, -0.225, 0.225, -0.115) - aw,
            sdSegment(u, v, 0.095, -0.005, 0.225, -0.115) - aw,
          );
          const topA = 1 - smoothstep(-pxScale * 1.2, pxScale * 1.2, dTop);
          if (topA > 0.001) {
            col = blendOver(col, 56, 210, 255, topA);
          }

          // Bottom baton arrow: Warm Amber (#fbbf24) — Human takeover
          const dBot = Math.min(
            sdSegment(u, v, -0.21, 0.115, 0.24, 0.115) - aw,
            sdSegment(u, v, -0.095, 0.005, -0.225, 0.115) - aw,
            sdSegment(u, v, -0.095, 0.225, -0.225, 0.115) - aw,
          );
          const botA = 1 - smoothstep(-pxScale * 1.2, pxScale * 1.2, dBot);
          if (botA > 0.001) {
            col = blendOver(col, 251, 191, 36, botA);
          }

          rAcc += col[0] * col[3];
          gAcc += col[1] * col[3];
          bAcc += col[2] * col[3];
          aAcc += col[3];
        }
      }

      const denom = sub * sub;
      const outA = aAcc / denom;
      const off = (y * size + x) * 4;
      if (outA > 1e-6) {
        rgba[off] = Math.round(clamp(rAcc / aAcc, 0, 255));
        rgba[off + 1] = Math.round(clamp(gAcc / aAcc, 0, 255));
        rgba[off + 2] = Math.round(clamp(bAcc / aAcc, 0, 255));
        rgba[off + 3] = Math.round(clamp(outA * 255, 0, 255));
      }
    }
  }
  return encodeRgbaPng(size, size, rgba);
}

/**
 * Encodes a standard Apple PNG-backed `.icns` container directly in pure Node
 * (supported natively by macOS 10.7–26 Finder, LaunchServices, and NSImage;
 * also tries macOS `iconutil` first when available outside restricted environments).
 */
export function encodeIcnsFromPngMap(pngBySize) {
  const entries = [
    ['icp4', 16],
    ['icp5', 32],
    ['icp6', 64],
    ['ic07', 128],
    ['ic08', 256],
    ['ic09', 512],
    ['ic10', 1024],
    ['ic11', 32],
    ['ic12', 64],
    ['ic13', 256],
    ['ic14', 512],
  ];
  const chunks = [];
  let totalLen = 8;
  for (const [osType, px] of entries) {
    const png = pngBySize.get(px);
    if (!png) continue;
    const hdr = Buffer.alloc(8);
    hdr.write(osType, 0, 4, 'ascii');
    hdr.writeUInt32BE(8 + png.length, 4);
    chunks.push(hdr, png);
    totalLen += 8 + png.length;
  }
  const fileHdr = Buffer.alloc(8);
  fileHdr.write('icns', 0, 4, 'ascii');
  fileHdr.writeUInt32BE(totalLen, 4);
  return Buffer.concat([fileHdr, ...chunks]);
}

export function generateAllIcons() {
  fs.mkdirSync(uiDir, { recursive: true });
  fs.mkdirSync(assetsDir, { recursive: true });

  const tray1xPath = path.join(uiDir, 'tray-iconTemplate.png');
  const tray2xPath = path.join(uiDir, 'tray-iconTemplate@2x.png');
  fs.writeFileSync(tray1xPath, renderTrayTemplatePng(18));
  fs.writeFileSync(tray2xPath, renderTrayTemplatePng(36));

  const icnsPath = path.join(assetsDir, 'BatonPass.icns');
  const specs = [
    ['icon_16x16.png', 16],
    ['icon_16x16@2x.png', 32],
    ['icon_32x32.png', 32],
    ['icon_32x32@2x.png', 64],
    ['icon_128x128.png', 128],
    ['icon_128x128@2x.png', 256],
    ['icon_256x256.png', 256],
    ['icon_256x256@2x.png', 512],
    ['icon_512x512.png', 512],
    ['icon_512x512@2x.png', 1024],
  ];
  const pngBySize = new Map();
  for (const [, px] of specs) {
    if (!pngBySize.has(px)) {
      pngBySize.set(px, renderAppIconPng(px));
    }
  }

  let builtWithIconutil = false;
  if (process.platform === 'darwin') {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-iconset-'));
    const iconsetDir = path.join(tmpDir, 'BatonPass.iconset');
    fs.mkdirSync(iconsetDir, { recursive: true });
    try {
      for (const [filename, px] of specs) {
        fs.writeFileSync(path.join(iconsetDir, filename), pngBySize.get(px));
      }
      execFileSync('iconutil', ['-c', 'icns', iconsetDir, '-o', icnsPath], { stdio: 'pipe' });
      builtWithIconutil = true;
    } catch {
      builtWithIconutil = false;
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  if (!builtWithIconutil) {
    fs.writeFileSync(icnsPath, encodeIcnsFromPngMap(pngBySize));
  }

  return { tray1xPath, tray2xPath, icnsPath, builtWithIconutil };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = generateAllIcons();
  console.log(
    `[icons:gen] generated:\n  - ${res.tray1xPath}\n  - ${res.tray2xPath}\n  - ${res.icnsPath}`,
  );
}
