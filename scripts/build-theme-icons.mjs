// Builds one web app manifest per style and theme, each with install icons in that look's colours,
// so an installed TrackFinance gets the icon and splash colours of the style the user picked.
// The colours are read from styles.css and themes.css, so re-run this after changing a style's tokens:
//   node scripts/build-theme-icons.mjs
// Needs sharp, which the Worker's dev dependencies already install (cd server && npm install).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sharp = createRequire(path.join(root, 'server', 'package.json'))('sharp');

const STYLES = ['classic', 'bank', 'minimal', 'ledger', 'graphite', 'nordic', 'sunny'];
const THEMES = ['light', 'dark'];
const TOKENS = ['--accent', '--accent-ink', '--bg', '--surface'];

// Top-level `selector { ... }` blocks of a stylesheet, keyed by the exact selector text.
function blocks(css) {
  const out = new Map();
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (const [, selector, body] of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(re)) {
    const vars = {};
    for (const [, name, value] of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) vars[name] = value.trim();
    out.set(selector.trim(), { ...(out.get(selector.trim()) || {}), ...vars });
  }
  return out;
}

const base = blocks(readFileSync(path.join(root, 'styles.css'), 'utf8'));
const styled = blocks(readFileSync(path.join(root, 'themes.css'), 'utf8'));

// Same cascade as the browser: themes.css comes later, so a style's light tokens also beat the base dark ones.
function tokens(style, theme) {
  const layers = [base.get(':root')];
  if (theme === 'dark') layers.push(base.get(':root[data-theme="dark"]'));
  layers.push(styled.get(`:root[data-style="${style}"]`));
  if (theme === 'dark') layers.push(styled.get(`:root[data-style="${style}"][data-theme="dark"]`));
  const all = Object.assign({}, ...layers.filter(Boolean));
  for (const t of TOKENS) {
    if (!/^#[0-9a-f]{6}$/i.test(all[t] || '')) throw new Error(`${style}/${theme}: ${t} is "${all[t]}", expected #rrggbb`);
  }
  return all;
}

// The receipt mark on the accent: a rounded tile for "any" icons, a full square that the OS crops for "maskable" ones
// (its mark is smaller to stay inside the safe zone). Geometry matches icons/icon-512.png and icon-maskable-512.png.
function iconSvg(fill, ink, maskable) {
  const tile = maskable
    ? '<rect width="512" height="512"/>'
    : '<rect x="31" y="31" width="450" height="450" rx="96"/>';
  const mark = maskable ? 'translate(132 132) scale(10.333)' : 'translate(118 118) scale(11.5)';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <g fill="${fill}">${tile}</g>
  <g transform="${mark}" fill="none" stroke="${ink}" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round">
    <path d="M6 3h12v18l-3-2-3 2-3-2-3 2z"/><path d="M9 8h6M9 12h6"/>
  </g>
</svg>`;
}

const template = JSON.parse(readFileSync(path.join(root, 'manifest.json'), 'utf8'));
mkdirSync(path.join(root, 'icons', 'themes'), { recursive: true });
mkdirSync(path.join(root, 'manifests'), { recursive: true });

for (const style of STYLES) {
  for (const theme of THEMES) {
    const name = `${style}-${theme}`;
    const t = tokens(style, theme);
    const icons = [];
    for (const maskable of [false, true]) {
      const svg = Buffer.from(iconSvg(t['--accent'], t['--accent-ink'], maskable));
      for (const size of [192, 512]) {
        const file = `${name}${maskable ? '-maskable' : ''}-${size}.png`;
        await sharp(svg, { density: 72 * size / 512 }).resize(size, size).png().toFile(path.join(root, 'icons', 'themes', file));
        icons.push({ src: `../icons/themes/${file}`, sizes: `${size}x${size}`, type: 'image/png', purpose: maskable ? 'maskable' : 'any' });
      }
    }
    // URLs are relative to manifests/; id is resolved against the origin, so it stays "./" and every variant
    // is the same installed app as the original manifest.json.
    const manifest = {
      ...template,
      id: template.id,
      start_url: '../',
      scope: '../',
      background_color: t['--bg'],
      theme_color: t['--surface'],
      icons,
    };
    writeFileSync(path.join(root, 'manifests', `${name}.json`), `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(`${name}: accent ${t['--accent']}, ink ${t['--accent-ink']}, bg ${t['--bg']}`);
  }
}
