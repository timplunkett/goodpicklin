// Regenerates every logo asset on the site from the Figma export.
//
//   1. In Figma, export the logo frame as SVG and save it over
//      design/logo-figma.svg (keep the letter layers named G and P).
//   2. npm run logo
//
// Favicons use a flat globe (no gradient) so they stay crisp at tiny sizes.
//
// Writes: assets/logo.svg, assets/logo-dark.svg, assets/logo.png, assets/og-image.png,
// assets/icons/*.png, favicon.svg, favicon.ico and apple-touch-icon.png, plus
// social/profile-picture.png for Instagram and other circular avatars (not
// published on the site).

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import sharp from 'sharp';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = (file) => path.join(root, file);

const SOURCE = 'design/logo-figma.svg';
const BG = '#f7f6ee'; // --bg in assets/main.css: behind icons that can't be transparent
const LETTER_OUTLINE = '#E8F2D0'; // drawn round the letters in dark mode only
// Favicons are tiny, so their globe drops the gradient for this flat colour.
const FAVICON_GLOBE = '#E8F2D0';
const SHARE = { width: 1200, height: 630, logoHeight: 520 };
// Circular avatars: the whole logo must sit inside this fraction of the circle's
// radius, leaving a small margin before the crop.
const AVATAR = { size: 1080, fill: 0.92 };

// Keeps the dark-green letters visible on dark backgrounds (dark-mode tabs,
// the site header in dark mode). Applies only to the SVG files.
const OUTLINE_RULE = `#G,#P,#letters path{stroke:${LETTER_OUTLINE};stroke-width:10;stroke-linejoin:round;paint-order:stroke}`;
const DARK_STYLE = `<style>@media (prefers-color-scheme: dark){${OUTLINE_RULE}}</style>`;
// Always outlined. The site header picks this file itself in dark mode,
// because some browsers (Safari and every iOS browser) ignore
// prefers-color-scheme inside an SVG loaded with <img>.
const OUTLINED_STYLE = `<style>${OUTLINE_RULE}</style>`;

const source = await readFile(out(SOURCE), 'utf8');
// Same artwork with every gradient fill (the globe's shading) made flat.
const flatSource = source.replace(/fill="url\(#[^"]+\)"/g, `fill="${FAVICON_GLOBE}"`);
const svgTag = source.match(/<svg\b[^>]*>/);
const viewBox = svgTag?.[0].match(/viewBox="([^"]+)"/);
if (!viewBox) {
  throw new Error(`${SOURCE}: no <svg viewBox="..."> found. Export the frame from Figma as SVG.`);
}
const [vbX, vbY, vbW, vbH] = viewBox[1].trim().split(/[\s,]+/).map(Number);

// Find the artwork's real bounds by rendering it and trimming the transparent
// edges, so the icons are centred however the Figma frame was drawn.
const SCAN = 2048;
const scale = SCAN / Math.max(vbW, vbH);
const scanSvg = setSvgAttrs(source, `${vbX} ${vbY} ${vbW} ${vbH}`, Math.round(vbW * scale), Math.round(vbH * scale));
const trimmed = await sharp(Buffer.from(scanSvg)).trim({ threshold: 1 }).toBuffer({ resolveWithObject: true });
const left = -trimmed.info.trimOffsetLeft / scale + vbX;
const top = -trimmed.info.trimOffsetTop / scale + vbY;
const width = trimmed.info.width / scale;
const height = trimmed.info.height / scale;

// A square viewBox around the artwork, with `pad` (a fraction of its size) on every side.
function squareViewBox(pad) {
  const side = Math.max(width, height) * (1 + 2 * pad);
  const cx = left + width / 2;
  const cy = top + height / 2;
  return [cx - side / 2, cy - side / 2, side, side].map((n) => +n.toFixed(2)).join(' ');
}

// Replace the root <svg> attributes that control framing and size.
function setSvgAttrs(svg, box, w, h) {
  return svg.replace(/<svg\b[^>]*>/, (tag) => {
    let t = tag.replace(/\s(viewBox|width|height)="[^"]*"/g, '');
    t = t.replace('<svg', `<svg viewBox="${box}"${w ? ` width="${w}" height="${h}"` : ''}`);
    return t;
  });
}

function webSvg(pad, src = source, style = DARK_STYLE) {
  let svg = setSvgAttrs(src, squareViewBox(pad));
  svg = svg.replace(/<svg\b([^>]*)>/, (tag, attrs) =>
    `<svg${attrs.replace(/\s(role|aria-label)="[^"]*"/g, '')} role="img" aria-label="Good Picklin’ logo">${style}`);
  return svg;
}

const rasterSvg = Buffer.from(setSvgAttrs(source, squareViewBox(0), 1024, 1024));
const master = await sharp(rasterSvg).png().toBuffer(); // 1024×1024, transparent
const flatMaster = await sharp(Buffer.from(setSvgAttrs(flatSource, squareViewBox(0), 1024, 1024))).png().toBuffer();

const png = (size, from = master) => sharp(from).resize(size, size).png().toBuffer();

// Logo centred on the site background, with `pad` (fraction of the side) around it.
async function onBackground(size, pad) {
  const inner = Math.round(size * (1 - 2 * pad));
  return sharp({ create: { width: size, height: size, channels: 4, background: BG } })
    .composite([{ input: await png(inner), gravity: 'center' }])
    .flatten({ background: BG })
    .removeAlpha()
    .png()
    .toBuffer();
}

// .ico holding PNG images (supported by every browser that still asks for one).
async function ico(sizes, from = master) {
  const images = await Promise.all(sizes.map((size) => png(size, from)));
  const header = Buffer.alloc(6 + 16 * sizes.length);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(sizes.length, 4);
  let offset = header.length;
  sizes.forEach((size, i) => {
    const entry = 6 + 16 * i;
    header.writeUInt8(size >= 256 ? 0 : size, entry);
    header.writeUInt8(size >= 256 ? 0 : size, entry + 1);
    header.writeUInt16LE(1, entry + 4); // colour planes
    header.writeUInt16LE(32, entry + 6); // bits per pixel
    header.writeUInt32LE(images[i].length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += images[i].length;
  });
  return Buffer.concat([header, ...images]);
}

// Square image for services that crop profile pictures to a circle. Finds the
// smallest circle that contains every visible pixel of the logo, then scales
// and centres the logo so that circle fits inside the crop.
async function profilePicture() {
  const N = 256;
  const { data } = await sharp(master).resize(N, N).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const points = [];
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      if (data[(y * N + x) * 4 + 3] > 8) points.push([x + 0.5, y + 0.5]);
    }
  }
  const maxDist = (cx, cy) => points.reduce((m, [x, y]) => Math.max(m, Math.hypot(x - cx, y - cy)), 0);
  // Search outward from the middle for the centre that needs the smallest circle.
  let best = { cx: N / 2, cy: N / 2, r: maxDist(N / 2, N / 2) };
  for (let step = N / 16; step >= 0.25; step /= 2) {
    let improved = true;
    while (improved) {
      improved = false;
      for (const [dx, dy] of [[step, 0], [-step, 0], [0, step], [0, -step]]) {
        const r = maxDist(best.cx + dx, best.cy + dy);
        if (r < best.r) {
          best = { cx: best.cx + dx, cy: best.cy + dy, r };
          improved = true;
        }
      }
    }
  }
  const { size, fill } = AVATAR;
  const k = (size / 2) * fill / best.r; // output px per sample px
  const logoSize = Math.round(N * k);
  const offsetX = Math.round(size / 2 - best.cx * k);
  const offsetY = Math.round(size / 2 - best.cy * k);
  return sharp({ create: { width: size, height: size, channels: 4, background: BG } })
    .composite([{ input: await png(logoSize), left: offsetX, top: offsetY }])
    .flatten({ background: BG })
    .removeAlpha()
    .png()
    .toBuffer();
}

async function shareImage() {
  const { width: w, height: h, logoHeight } = SHARE;
  return sharp({ create: { width: w, height: h, channels: 4, background: BG } })
    .composite([{ input: await png(logoHeight), gravity: 'center' }])
    .flatten({ background: BG })
    .removeAlpha()
    .png()
    .toBuffer();
}

await mkdir(out('assets/icons'), { recursive: true });
await mkdir(out('social'), { recursive: true });

const files = {
  'assets/logo.svg': webSvg(0.02),
  'assets/logo-dark.svg': webSvg(0.02, source, OUTLINED_STYLE),
  'favicon.svg': webSvg(0, flatSource),
  'assets/logo.png': await png(512),
  'favicon.ico': await ico([16, 32, 48], flatMaster),
  'apple-touch-icon.png': await onBackground(180, 0.1),
  'assets/icons/icon-192.png': await onBackground(192, 0.1),
  'assets/icons/icon-512.png': await onBackground(512, 0.1),
  // Android crops this one to a circle or squircle, so it gets a wider margin.
  'assets/icons/icon-maskable-512.png': await onBackground(512, 0.2),
  'assets/og-image.png': await shareImage(),
  'social/profile-picture.png': await profilePicture(),
};

for (const [file, data] of Object.entries(files)) {
  await writeFile(out(file), data);
  console.log(`wrote ${file}`);
}
console.log('\nLink previews are cached by Slack, iMessage, etc.: re-share a link to see a new og-image.');
