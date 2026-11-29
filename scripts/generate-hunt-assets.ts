/**
 * Hunt cartography asset generator.
 *
 * Produces the seamless overlays layered onto the hunt page:
 *
 *   1. paper_stains.svg        — large foxing/stain overlay, wrapped so it
 *                                tiles without visible rectangular seams
 *
 * The paper surface and the torn deckle edge are NOT generated. They come from
 * real artwork already in the repo:
 *   map surface  -> public/images/hunt/parchment_tile.jpg
 *   map edge     -> public/images/treasure-map.png   (applied as a CSS mask)
 *   panel/box    -> public/images/wanted/poster_parchment_bg.jpg
 *   torn box edge-> public/images/wanted/poster_parchment_clean.png
 *
 * The `generateAgedPaperTile` / `generateTornEdgeMask` helpers below are kept
 * for reuse but are not invoked by main(); nothing on the hunt page references
 * their output at present.
 *
 * Everything is procedural — no new dependencies. PNG encoding is hand-rolled
 * on top of node:zlib.
 *
 * Usage: npx tsx scripts/generate-hunt-assets.ts
 */

import { deflateSync } from "node:zlib";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Shared colour language
//
// Sampled from public/images/hunt/parchment_tile.jpg so the generated paper
// and the existing scroll parchment read as the same material. The old
// deckle_edge_*.png were ~#C8862F saturated orange; these replace them.
// ---------------------------------------------------------------------------
const PAPER = { r: 0xd2, g: 0xa8, b: 0x5a } as const; // golden vellum
const PAPER_LIGHT = { r: 0xec, g: 0xcb, b: 0x86 } as const; // lit fibre
const PAPER_DARK = { r: 0x9a, g: 0x72, b: 0x35 } as const; // stain / foxing

const OUT_DIR = join(process.cwd(), "public", "images", "hunt");

// ---------------------------------------------------------------------------
// Deterministic PRNG (mulberry32) so regeneration is reproducible
// ---------------------------------------------------------------------------
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const smooth = (t: number) => t * t * (3 - 2 * t);

// ---------------------------------------------------------------------------
// Tileable value noise: the integer lattice wraps, so the tile is seamless.
// ---------------------------------------------------------------------------
function makeTileableNoise(seed: number, period: number) {
  const rand = mulberry32(seed);
  const lattice = new Float32Array(period * period);
  for (let i = 0; i < lattice.length; i++) lattice[i] = rand();

  return (x: number, y: number) => {
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    const tx = smooth(x - xi);
    const ty = smooth(y - yi);
    const x0 = ((xi % period) + period) % period;
    const y0 = ((yi % period) + period) % period;
    const x1 = (x0 + 1) % period;
    const y1 = (y0 + 1) % period;

    const a = lattice[y0 * period + x0];
    const b = lattice[y0 * period + x1];
    const c = lattice[y1 * period + x0];
    const d = lattice[y1 * period + x1];

    return lerp(lerp(a, b, tx), lerp(c, d, tx), ty);
  };
}

/** Fractal Brownian motion over tileable octaves. */
function makeFbm(seed: number, size: number, basePeriod: number, octaves: number) {
  const layers = Array.from({ length: octaves }, (_, i) => ({
    noise: makeTileableNoise(seed + i * 7919, basePeriod * 2 ** i),
    freq: 2 ** i,
    amp: 0.5 ** i,
  }));
  const norm = layers.reduce((s, l) => s + l.amp, 0);

  return (u: number, v: number) => {
    let sum = 0;
    for (const l of layers) {
      sum += l.noise(u * l.freq * basePeriod, v * l.freq * basePeriod) * l.amp;
    }
    return sum / norm;
  };
}

// ---------------------------------------------------------------------------
// Minimal PNG encoder (RGBA, filter type 0)
// ---------------------------------------------------------------------------
function crc32(buf: Uint8Array): number {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), Buffer.from(data)]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePng(width: number, height: number, rgba: Uint8Array): Buffer {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 9 })),
    pngChunk("IEND", new Uint8Array(0)),
  ]);
}

// ---------------------------------------------------------------------------
// 1. Aged parchment tile
// ---------------------------------------------------------------------------
export function generateAgedPaperTile(size = 512) {
  const mottle = makeFbm(1337, size, 4, 5);
  const blotch = makeFbm(90210, size, 2, 3);
  const rand = mulberry32(4242);

  // Foxing spots: sparse dark blooms, wrapped so they tile.
  const spots = Array.from({ length: 14 }, () => ({
    x: rand() * size,
    y: rand() * size,
    r: 18 + rand() * 46,
    strength: 0.25 + rand() * 0.45,
  }));

  const rgba = new Uint8Array(size * size * 4);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const v = y / size;

      // Fibre: heavily stretched horizontal grain + fine vertical tooth.
      const fibre = mottle(u, v * 6.0) * 0.55 + mottle(u * 5.0, v) * 0.18;
      // Bias toward the base tone: a wide tonal swing here reads as a blurry
      // gradient once tiled, not as paper.
      const tone = 0.42 + fibre * 0.34;

      // Large-scale staining.
      const stain = blotch(u, v);
      const stainAmt = clamp01((stain - 0.56) * 2.1) * 0.3;

      // Foxing: distance to nearest wrapped spot centre.
      let foxing = 0;
      for (const s of spots) {
        const dx = Math.min(Math.abs(x - s.x), size - Math.abs(x - s.x));
        const dy = Math.min(Math.abs(y - s.y), size - Math.abs(y - s.y));
        const d = Math.hypot(dx, dy);
        if (d < s.r) {
          const fall = 1 - d / s.r;
          foxing = Math.max(foxing, fall * fall * s.strength);
        }
      }

      // Blend base -> light -> dark.
      const t = clamp01(tone - stainAmt * 0.55 - foxing * 0.5);
      let r: number, g: number, b: number;

      if (t < 0.5) {
        const k = t / 0.5;
        r = lerp(PAPER_DARK.r, PAPER.r, k);
        g = lerp(PAPER_DARK.g, PAPER.g, k);
        b = lerp(PAPER_DARK.b, PAPER.b, k);
      } else {
        const k = (t - 0.5) / 0.5;
        r = lerp(PAPER.r, PAPER_LIGHT.r, k);
        g = lerp(PAPER.g, PAPER_LIGHT.g, k);
        b = lerp(PAPER.b, PAPER_LIGHT.b, k);
      }

      // Foxing is a multiply-darkening, not a hue shift.
      const dark = 1 - foxing * 0.28;
      r *= dark;
      g *= dark;
      b *= dark;

      const i = (y * size + x) * 4;
      rgba[i] = Math.round(clamp01(r / 255) * 255);
      rgba[i + 1] = Math.round(clamp01(g / 255) * 255);
      rgba[i + 2] = Math.round(clamp01(b / 255) * 255);
      rgba[i + 3] = 255; // fully opaque; alpha is not needed for the tile
    }
  }

  const file = join(OUT_DIR, "paper_aged_tile.png");
  writeFileSync(file, encodePng(size, size, rgba));
  console.log(`  ✓ paper_aged_tile.png  (${size}x${size}, seamless)`);
  return file;
}

// ---------------------------------------------------------------------------
// 2. Vertically tileable deckle-edge alpha mask
//
// The previous deckle_edge_*.png were opaque orange overlays that had to
// *match* the parchment colour and didn't — so they read as orange stripes.
// A mask inverts that: it CUTS the parchment along a torn line, so the
// parchment keeps its own colour and the edge can never mismatch.
//
// The x offset is made periodic (value at y=0 equals value at y=SEGMENT) so
// the mask repeats vertically with no visible seam.
// ---------------------------------------------------------------------------
export function generateTornEdgeMask() {
  const W = 64;
  const SEGMENT = 300;
  const minTear = 2;
  const maxTear = 13;

  const base = makeTileableNoise(777, 32);
  const fine = makeTileableNoise(31337, 96);

  const tearAt = (t: number) => {
    const a = base(t, 0.5); // slow wandering bite
    const b = fine(t, 0.5); // fine paper fibre tear
    return minTear + (a * 0.62 + b * 0.38) * (maxTear - minTear);
  };

  const STEP = 6;
  const pts: string[] = [];

  for (let y = 0; y <= SEGMENT; y += STEP) {
    const t = y / SEGMENT;
    const left = tearAt(t).toFixed(2);
    const right = (W - tearAt(t + 0.5)).toFixed(2);
    pts.push(`${y === 0 ? "M" : "L"} ${left} ${y} L ${right} ${y}`);
  }
  pts.push("Z");

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${SEGMENT}" viewBox="0 0 ${W} ${SEGMENT}">
  <title>Antique parchment deckle edge (alpha mask)</title>
  <desc>White keeps the parchment, black tears it away. Tile vertically with background-size 100% ${SEGMENT}px.</desc>
  <rect width="${W}" height="${SEGMENT}" fill="#ffffff"/>
  <path d="${pts.join(" ")}" fill="#000000" fill-rule="evenodd"/>
</svg>
`;

  const file = join(OUT_DIR, "torn_edge_mask.svg");
  writeFileSync(file, svg);
  console.log(`  ✓ torn_edge_mask.svg   (${W}x${SEGMENT}, tileable, ${pts.length} segments)`);
  return file;
}

// ---------------------------------------------------------------------------
// 3. Large stain overlay for the page backdrop
// ---------------------------------------------------------------------------
function generatePaperStains() {
  const rand = mulberry32(2718);
  const W = 1600;
  const H = 1200;

  // Kept deliberately faint and neutral-warm. Earlier values (up to 0.21 alpha
  // of #3f2a12) were strong enough to brown out the whole parchment.
  const blobs = Array.from({ length: 26 }, () => {
    const x = rand() * W;
    const y = rand() * H;
    const rx = 70 + rand() * 240;
    const ry = 55 + rand() * 190;
    const rot = rand() * 180;
    const op = (0.02 + rand() * 0.055).toFixed(3);
    const fill = rand() > 0.5 ? "#7a5a33" : "#5a4022";

    // Emit each blob nine times, wrapped across the tile boundary, so the
    // overlay tiles seamlessly. Without this the ellipses are sliced at the
    // edge and the repeat shows up as obvious rectangular brightness steps.
    let out = "";
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const cx = x + dx * W;
        const cy = y + dy * H;
        if (cx + rx < 0 || cx - rx > W || cy + ry < 0 || cy - ry > H) continue;
        out +=
          `<ellipse cx="${cx.toFixed(0)}" cy="${cy.toFixed(0)}" rx="${rx.toFixed(0)}" ry="${ry.toFixed(0)}" ` +
          `transform="rotate(${rot.toFixed(1)} ${cx.toFixed(0)} ${cy.toFixed(0)})" fill="${fill}" opacity="${op}"/>\n    `;
      }
    }
    return out;
  }).join("");

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <title>Antique paper stains and foxing (seamlessly tileable)</title>
  <g>
    ${blobs}
  </g>
</svg>
`;

  const file = join(OUT_DIR, "paper_stains.svg");
  writeFileSync(file, svg);
  console.log(`  ✓ paper_stains.svg     (26 stains, wrapped, seamless)`);
  return file;
}

// ---------------------------------------------------------------------------
function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  console.log("Generating hunt cartography assets...");

  // Only the seamless, tiling overlays are generated. The paper itself and the
  // torn deckle edge now come from real artwork in the repo:
  //   surface -> public/images/hunt/parchment_tile.jpg
  //   edge    -> public/images/treasure-map.png  (used as a CSS mask)
  //   boxes   -> public/images/wanted/poster_parchment_{bg.jpg,clean.png}
  generatePaperStains();
  console.log("Done.");
}

main();
