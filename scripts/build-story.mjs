// Builds the Instagram story that promotes the next open play.
//
//   npm run story                      # next Saturday (today, if it's Saturday)
//   npm run story -- --date 2027-01-09 # a specific Saturday
//
// Run on the Friday before, the headline says "tomorrow!" instead of
// "Saturday!", and the date line says "Sat, Dec 12" so the day is still there.
//
// Writes social/story-YYYY-MM-DD.png (1080×1920). Open play is always on
// Saturday from 1:00 to 3:30 PM at Ballers Philly, so only the date changes.
// The gap between the date line and the bullets is left empty for the link
// sticker added in Instagram.
//
// Uses the logo in assets/logo.svg, the Ballers logo in design/ballers-logo.png
// and the Inter font in design/fonts/ (SIL Open Font License), so the image
// looks the same on any computer.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import sharp from 'sharp';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = (file) => path.join(root, file);

const TIME = '1:00–3:30 PM';
const BULLETS = ['All levels', 'Facilitated paddle line', 'Rotating partners'];

// Dark palette from assets/main.css.
const C = {
  bg: '#12170e',
  surface: '#1b2215',
  text: '#edf1e5',
  border: '#33402a',
  accent: '#c5e063', // --ball
  glow: '#2f5d1e', // light-mode --accent
  letterOutline: '#E8F2D0', // same outline the logo gets in dark mode
};

const W = 1080;
const H = 1920;
const FONTS = {
  black: out('design/fonts/Inter-Black.ttf'),
  extraBold: out('design/fonts/Inter-ExtraBold.ttf'),
};

// --- Date ------------------------------------------------------------------

// "Today" in Philadelphia, whatever the computer's time zone, as noon UTC so
// adding days never crosses a date boundary.
const today = new Date(`${new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })}T12:00:00Z`);
const DAY = 24 * 60 * 60 * 1000;

function nextSaturday() {
  const d = new Date(today);
  d.setUTCDate(d.getUTCDate() + ((6 - d.getUTCDay() + 7) % 7));
  return d;
}

function parseDateArg() {
  const i = process.argv.indexOf('--date');
  if (i === -1) return nextSaturday();
  const value = process.argv[i + 1];
  const d = new Date(`${value}T12:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value ?? '') || Number.isNaN(d.getTime())) {
    throw new Error('--date must look like 2027-01-09');
  }
  if (d.getUTCDay() !== 6) console.warn(`warning: ${value} is not a Saturday`);
  return d;
}

const date = parseDateArg();
const iso = date.toISOString().slice(0, 10);
const shortDate = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const isTomorrow = date.getTime() - today.getTime() === DAY;
const HEADLINE = ['Open play', isTomorrow ? 'tomorrow!' : 'Saturday!'];

// --- Drawing helpers -------------------------------------------------------

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Renders one line of text and returns { input, width, height }.
// `tracking` is extra letter spacing in px.
async function text(str, { size, color, font = 'black', tracking = 0 }) {
  const family = font === 'black' ? 'Inter Black' : 'Inter ExtraBold';
  const spacing = tracking ? ` letter_spacing="${Math.round(tracking * 1024)}"` : '';
  const { data, info } = await sharp({
    text: {
      text: `<span foreground="${color}"${spacing}>${esc(str)}</span>`,
      font: `${family} ${size}`,
      fontfile: FONTS[font],
      dpi: 72,
      rgba: true,
    },
  }).png().toBuffer({ resolveWithObject: true });
  return { input: data, width: info.width, height: info.height };
}

const centered = (img, top) => ({ input: img.input, top: Math.round(top), left: Math.round((W - img.width) / 2) });

async function gpLogo(size) {
  let svg = await readFile(out('assets/logo.svg'), 'utf8');
  // Apply the dark-mode letter outline directly: the rasterizer ignores
  // prefers-color-scheme.
  svg = svg.replace(/<style>.*?<\/style>/s, '');
  svg = svg.replace(/<path id="(G|P)"/g,
    `<path stroke="${C.letterOutline}" stroke-width="10" stroke-linejoin="round" paint-order="stroke" id="$1"`);
  svg = svg.replace(/<svg\b/, `<svg width="${size}" height="${size}"`);
  return sharp(Buffer.from(svg)).resize(size, size).png().toBuffer();
}

async function ballersLogo(width) {
  // The source is black on transparent; keep its shape, paint it white.
  const alpha = await sharp(out('design/ballers-logo.png')).resize({ width }).extractChannel('alpha').toBuffer();
  const { height } = await sharp(alpha).metadata();
  const input = await sharp({ create: { width, height, channels: 3, background: '#ffffff' } })
    .joinChannel(alpha)
    .png()
    .toBuffer();
  return { input, width, height };
}

function background() {
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
    <defs><radialGradient id="g" cx="${W / 2}" cy="190" r="750" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="${C.glow}"/><stop offset="1" stop-color="${C.bg}" stop-opacity="0"/>
    </radialGradient></defs>
    <rect width="100%" height="100%" fill="${C.bg}"/>
    <rect width="100%" height="100%" fill="url(#g)"/>
  </svg>`);
}

// --- Layout ----------------------------------------------------------------

// Lays out images side by side (or stacked), centered on each other.
async function lockup(items, { gap, vertical = false }) {
  const width = vertical ? Math.max(...items.map((i) => i.width)) : items.reduce((n, i) => n + i.width, 0) + gap * (items.length - 1);
  const height = vertical ? items.reduce((n, i) => n + i.height, 0) + gap * (items.length - 1) : Math.max(...items.map((i) => i.height));
  let pos = 0;
  const parts = items.map((i) => {
    const part = vertical
      ? { input: i.input, top: pos, left: Math.round((width - i.width) / 2) }
      : { input: i.input, left: pos, top: Math.round((height - i.height) / 2 + (i.nudge ?? 0)) };
    pos += (vertical ? i.height : i.width) + gap;
    return part;
  });
  const input = await sharp({ create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite(parts).png().toBuffer();
  return { input, width, height };
}

function cross(size) {
  const s = size, p = 3;
  return {
    input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${s}" height="${s}">
      <path d="M${p} ${p}L${s - p} ${s - p}M${s - p} ${p}L${p} ${s - p}" stroke="${C.accent}" stroke-width="5" stroke-linecap="round"/></svg>`),
    width: s, height: s,
  };
}

const gp = async (size) => ({ input: await gpLogo(size), width: size, height: size });

// Our logo, then "GOOD PICKLIN’ ╳ Ballers" underneath.
const name = await text('GOOD PICKLIN’', { size: 52, color: C.accent, font: 'extraBold', tracking: 5 });
const partners = await lockup([name, cross(36), { ...(await ballersLogo(360)), nudge: 10 }], { gap: 30 });
const header = await lockup([await gp(260), partners], { gap: 36, vertical: true });

// Blocks top to bottom; `after` is the space below each one.
const blocks = [{ ...header, after: 70 }];
for (const [i, line] of HEADLINE.entries()) {
  const img = await text(line, { size: 164, color: i === 0 ? C.text : C.accent, tracking: -5 });
  blocks.push({ ...img, height: 150, after: i === HEADLINE.length - 1 ? 50 : 0 });
}
const when = await text(`${isTomorrow ? 'Sat, ' : ''}${shortDate} · ${TIME}`, { size: 60, color: C.text, font: 'extraBold' });
// The gap below the date line is left empty for the Instagram link sticker.
blocks.push({ ...when, after: 260 });

const card = { left: 90, width: W - 180, padX: 48, padY: 40, row: 86 };
const cardHeight = card.padY * 2 + card.row * BULLETS.length;

// Center everything between Instagram's top and bottom controls.
const SAFE = { top: 200, bottom: 1700 };
const total = blocks.reduce((n, b) => n + b.height + b.after, 0) + cardHeight;
let y = Math.round(SAFE.top + (SAFE.bottom - SAFE.top - total) / 2);

const layers = [];
for (const b of blocks) {
  layers.push(centered(b, y));
  y += b.height + b.after;
}
// Card with bullet list, left-aligned inside.
layers.push({
  input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${card.width}" height="${cardHeight}">
    <rect x="1.5" y="1.5" width="${card.width - 3}" height="${cardHeight - 3}" rx="36"
      fill="${C.surface}" stroke="${C.border}" stroke-width="3"/>
    ${BULLETS.map((_, i) => `<circle cx="${card.padX + 13}" cy="${card.padY + card.row * i + card.row / 2}" r="13" fill="${C.accent}"/>`).join('')}
  </svg>`),
  top: y,
  left: card.left,
});
for (const [i, label] of BULLETS.entries()) {
  const img = await text(label, { size: 54, color: C.text, font: 'extraBold' });
  layers.push({
    input: img.input,
    left: card.left + card.padX + 54,
    top: Math.round(y + card.padY + card.row * i + (card.row - img.height) / 2),
  });
}

// --- Write -----------------------------------------------------------------

await mkdir(out('social'), { recursive: true });
const file = `social/story-${iso}.png`;
const png = await sharp(background()).composite(layers).png().toBuffer();
await writeFile(out(file), png);
console.log(`wrote ${file} (${HEADLINE[1]} ${shortDate}, ${TIME})`);
