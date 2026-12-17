#!/usr/bin/env node
/**
 * Generates animated SVG assets for the GitHub profile README directly from
 * Niaev/niaev.github.io's 3D wireframe hologram engine, skyline artwork, and fonts.
 *
 * Usage:
 *   node scripts/generate-assets.mjs
 *   node scripts/generate-assets.mjs --site-dir /path/to/local/site-assets
 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'assets');
const RAW_BASE = 'https://raw.githubusercontent.com/Niaev/niaev.github.io/master';

const args = process.argv.slice(2);
const siteDirIdx = args.indexOf('--site-dir');
const SITE_DIR = siteDirIdx !== -1 ? path.resolve(args[siteDirIdx + 1]) : null;

const SKILL_SHAPES = [
  { name: 'code', scale: 1.95, frames: 32, duration: 4.5 },
  { name: 'database', scale: 1.95, frames: 32, duration: 4.5 },
  { name: 'plot', scale: 1.92, frames: 32, duration: 4.5 },
  { name: 'gear', scale: 1.95, frames: 32, duration: 4.5, ryOffset: 0.55 },
  { name: 'server', scale: 1.95, frames: 32, duration: 4.5 },
  { name: 'robot', scale: 1.95, frames: 32, duration: 4.5 }
];

async function loadAsset(remoteRelPath, localCandidates = []) {
  if (SITE_DIR) {
    for (const rel of [remoteRelPath, ...localCandidates]) {
      const full = path.join(SITE_DIR, rel);
      if (fs.existsSync(full)) return fs.readFileSync(full);
    }
  }
  const url = `${RAW_BASE}/${remoteRelPath}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch ${url}: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

function loadHologramsEngine(sourceCode) {
  const sandbox = {
    module: { exports: {} },
    exports: {},
    Math,
    Set,
    Map,
    WeakMap,
    Array,
    Object,
    Number,
    String,
    Boolean,
    console
  };
  sandbox.exports = sandbox.module.exports;
  vm.runInNewContext(sourceCode, sandbox, { filename: 'holograms.js' });
  return sandbox.module.exports;
}

// Half-pixel precision keeps curves crisp while keeping SVG paths very compact
function fmt(n) {
  const rounded = Math.round(n * 2) / 2;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

function fmtOpacity(a) {
  if (a >= 0.995) return null;
  const q = Math.round(a * 50) / 50; // 0.02 quantization buckets identical faces cleanly
  return String(Math.max(0.02, Math.min(0.98, q))).replace(/^0\./, '.');
}

function parseColor(colorStr) {
  if (!colorStr || typeof colorStr !== 'string') return { color: 'none', alpha: 1 };
  const rgba = colorStr.match(/^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([\d.]+)\s*\)$/i);
  if (rgba) {
    const hex = '#' + [rgba[1], rgba[2], rgba[3]]
      .map(v => Number(v).toString(16).padStart(2, '0'))
      .join('');
    return { color: hex, alpha: Number(rgba[4]) };
  }
  return { color: colorStr, alpha: 1 };
}

/**
 * Shared style registry across all frames of an SVG so every fill/stroke
 * style is emitted once in <style> and referenced by a short CSS class.
 */
function createStyleRegistry() {
  const map = new Map();
  const rules = [];
  let idCounter = 0;

  return {
    getClass(cssBody) {
      let cls = map.get(cssBody);
      if (!cls) {
        cls = `c${map.size.toString(36)}`;
        map.set(cssBody, cls);
        rules.push(`.${cls}{${cssBody}}`);
      }
      return cls;
    },
    nextPathId() {
      return `p${(idCounter++).toString(36)}`;
    },
    toCss() {
      return rules.join('');
    }
  };
}

/**
 * Lightweight Canvas 2D mock that translates renderHologramFrame() calls
 * into compact, style-deduplicated vector SVG elements.
 */
function createSvgContext(styles, { skipClippedScanlines = true } = {}) {
  const elements = [];
  let pathTokens = [];
  let lastCmd = '';
  let arcs = [];
  let clipDepth = 0;
  let lastStrokeD = null;
  let lastStrokeId = null;

  let state = {
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    globalAlpha: 1,
    lineDash: []
  };
  const stack = [];

  const ctx = {
    get fillStyle() { return state.fillStyle; },
    set fillStyle(v) { state.fillStyle = v; },
    get strokeStyle() { return state.strokeStyle; },
    set strokeStyle(v) { state.strokeStyle = v; },
    get lineWidth() { return state.lineWidth; },
    set lineWidth(v) { state.lineWidth = v; },
    get lineCap() { return state.lineCap; },
    set lineCap(v) { state.lineCap = v; },
    get lineJoin() { return state.lineJoin; },
    set lineJoin(v) { state.lineJoin = v; },
    get globalAlpha() { return state.globalAlpha; },
    set globalAlpha(v) { state.globalAlpha = v; },

    clearRect() {},
    save() {
      stack.push({ ...state, lineDash: [...state.lineDash], clipDepth });
    },
    restore() {
      const prev = stack.pop();
      if (prev) {
        clipDepth = prev.clipDepth;
        state = {
          fillStyle: prev.fillStyle,
          strokeStyle: prev.strokeStyle,
          lineWidth: prev.lineWidth,
          lineCap: prev.lineCap,
          lineJoin: prev.lineJoin,
          globalAlpha: prev.globalAlpha,
          lineDash: prev.lineDash
        };
      }
    },
    setLineDash(arr) {
      state.lineDash = Array.isArray(arr) ? [...arr] : [];
    },
    beginPath() {
      pathTokens = [];
      lastCmd = '';
      arcs = [];
    },
    moveTo(x, y) {
      pathTokens.push(`M${fmt(x)} ${fmt(y)}`);
      lastCmd = 'M';
    },
    lineTo(x, y) {
      // After M or L, omit repeated L command (implicit lineto in SVG path syntax)
      const prefix = (lastCmd === 'M' || lastCmd === 'L') ? ' ' : 'L';
      pathTokens.push(`${prefix}${fmt(x)} ${fmt(y)}`);
      lastCmd = 'L';
    },
    closePath() {
      pathTokens.push('Z');
      lastCmd = 'Z';
    },
    arc(x, y, r) {
      arcs.push([x, y, r]);
    },
    clip() {
      clipDepth++;
    },
    createLinearGradient() {
      return { addColorStop() {} };
    },
    createRadialGradient() {
      return { addColorStop() {} };
    },
    fillRect() {
      if (skipClippedScanlines && clipDepth > 0) return;
    },
    fill() {
      if (skipClippedScanlines && clipDepth > 0) return;
      if (typeof state.fillStyle !== 'string') return;
      const { color, alpha } = parseColor(state.fillStyle);
      const effOp = fmtOpacity(alpha * state.globalAlpha);

      // Render crisp vertex dots as zero-length round-capped strokes (much smaller than <circle>)
      if (arcs.length > 0) {
        const r = arcs[0][2];
        const parts = [
          'fill:none',
          `stroke:${color}`,
          `stroke-width:${fmt(r * 2)}`,
          'stroke-linecap:round'
        ];
        if (effOp) parts.push(`stroke-opacity:${effOp}`);
        const cls = styles.getClass(parts.join(';'));
        const d = arcs.map(([x, y]) => `M${fmt(x)} ${fmt(y)}h0`).join('');
        elements.push(`<path class="${cls}" d="${d}"/>`);
        lastStrokeD = null;
        return;
      }

      if (!pathTokens.length) return;
      const parts = [`fill:${color}`];
      if (effOp) parts.push(`fill-opacity:${effOp}`);
      const cls = styles.getClass(parts.join(';'));
      elements.push(`<path class="${cls}" d="${pathTokens.join('')}"/>`);
      lastStrokeD = null;
    },
    stroke() {
      if (skipClippedScanlines && clipDepth > 0) return;
      if (!pathTokens.length || typeof state.strokeStyle !== 'string') return;
      const { color, alpha } = parseColor(state.strokeStyle);
      const effOp = fmtOpacity(alpha * state.globalAlpha);
      const parts = [
        'fill:none',
        `stroke:${color}`,
        `stroke-width:${fmt(state.lineWidth)}`
      ];
      if (effOp) parts.push(`stroke-opacity:${effOp}`);
      if (state.lineCap && state.lineCap !== 'butt') parts.push(`stroke-linecap:${state.lineCap}`);
      if (state.lineJoin && state.lineJoin !== 'miter') parts.push(`stroke-linejoin:${state.lineJoin}`);
      if (state.lineDash.length) parts.push(`stroke-dasharray:${state.lineDash.join(' ')}`);
      const cls = styles.getClass(parts.join(';'));
      const d = pathTokens.join('');

      // Reuse path geometry when renderHologramFrame paints wide glow + core over identical edges
      if (d === lastStrokeD && lastStrokeId) {
        elements.push(`<use href="#${lastStrokeId}" class="${cls}"/>`);
        return;
      }

      const pid = styles.nextPathId();
      elements.push(`<path id="${pid}" class="${cls}" d="${d}"/>`);
      lastStrokeD = d;
      lastStrokeId = pid;
    },
    getMarkup() {
      return elements.join('');
    }
  };

  return ctx;
}

function renderSpinFrames(engine, styles, shapeName, { size, scale, frames, duration, vhs = false, ryOffset = 0 }) {
  const shape = engine.getShapeGeometry(shapeName);
  const dt = duration / frames;
  const groups = [];

  for (let i = 0; i < frames; i++) {
    const progress = i / frames;
    const ry = shape.defaultAngles.ry + ryOffset + progress * Math.PI * 2;
    const rx = shape.defaultAngles.rx;
    const rz = shape.defaultAngles.rz;
    // Align vertical bob cycle with the full spin loop so frame 0 == frame N
    const time = (progress * Math.PI * 2) / 2.1;

    const ctx = createSvgContext(styles, { skipClippedScanlines: true });
    engine.renderHologramFrame(ctx, size, size, shape, {
      rx,
      ry,
      rz,
      time,
      vhs,
      reducedMotion: false,
      tone: 'ice',
      pulse: 0,
      hovered: false,
      showBase: false,
      glitchOffset: 0,
      fovScale: scale
    });

    const delay = i === 0 ? 0 : -((frames - i) * dt);
    const delayStyle = delay === 0 ? '' : ` style="animation-delay:${delay.toFixed(3)}s"`;
    const idAttr = i === 0 ? ' id="f0"' : '';
    groups.push(`<g${idAttr} class="f"${delayStyle}>${ctx.getMarkup()}</g>`);
  }

  return groups.join('\n');
}

function buildSkillTileSvg(engine, { name, scale, frames, duration, ryOffset = 0 }) {
  const styles = createStyleRegistry();
  const holdPct = ((100 / frames) + 0.05).toFixed(3);
  const framesMarkup = renderSpinFrames(engine, styles, name, {
    size: 78,
    scale,
    frames,
    duration,
    vhs: false,
    ryOffset
  });

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 86 86" width="86" height="86" role="img" aria-label="${name} 3D hologram">
<defs>
  <radialGradient id="bg" cx="50%" cy="56%" r="62%">
    <stop offset="0%" stop-color="#16354c" stop-opacity=".75"/>
    <stop offset="78%" stop-color="#161f27" stop-opacity=".96"/>
    <stop offset="100%" stop-color="#141c23"/>
  </radialGradient>
  <linearGradient id="emitter" x1="0%" y1="0%" x2="100%" y2="0%">
    <stop offset="0%" stop-color="#8bccf4" stop-opacity="0"/>
    <stop offset="50%" stop-color="#8bccf4" stop-opacity=".68"/>
    <stop offset="100%" stop-color="#8bccf4" stop-opacity="0"/>
  </linearGradient>
  <linearGradient id="glowUp" x1="0%" y1="100%" x2="0%" y2="0%">
    <stop offset="0%" stop-color="#6ec9ff" stop-opacity=".26"/>
    <stop offset="100%" stop-color="#6ec9ff" stop-opacity="0"/>
  </linearGradient>
  <pattern id="scan" width="4" height="3" patternUnits="userSpaceOnUse">
    <rect y="2" width="4" height="1" fill="#8bccf4" fill-opacity=".05"/>
  </pattern>
  <style>
    .f{opacity:0;animation:spin ${duration}s steps(1,end) infinite}
    @keyframes spin{0%{opacity:1}${holdPct}%{opacity:0}100%{opacity:0}}
    ${styles.toCss()}
    @media (prefers-reduced-motion:reduce){.f{animation:none;opacity:0}#f0{opacity:1}}
  </style>
</defs>
<rect x="0.5" y="0.5" width="85" height="85" rx="4" fill="#161f27"/>
<rect x="0.5" y="0.5" width="85" height="85" rx="4" fill="url(#bg)"/>
<rect x="1" y="64" width="84" height="21" rx="3" fill="url(#glowUp)"/>
<rect x="1" y="1" width="84" height="84" rx="3" fill="url(#scan)"/>
<rect x="3.5" y="3.5" width="79" height="79" rx="2" fill="none" stroke="#385568" stroke-opacity=".48"/>
<rect x="0.5" y="0.5" width="85" height="85" rx="4" fill="none" stroke="#304757"/>
<rect x="16" y="76.5" width="54" height="1.5" rx=".75" fill="url(#emitter)"/>
<g transform="translate(4 4)">
${framesMarkup}
</g>
</svg>
`;
}

function optimizeHeroImageWebp(rawBuf, label = 'hero') {
  const tmpIn = path.join(OUT_DIR, `.tmp-${label}-in.webp`);
  const tmpOut = path.join(OUT_DIR, `.tmp-${label}-out.webp`);
  try {
    fs.writeFileSync(tmpIn, rawBuf);
    execFileSync('convert', [
      tmpIn,
      '-resize', '900x360!',
      '-quality', '78',
      '-define', 'webp:method=6',
      tmpOut
    ], { stdio: 'ignore' });
    return fs.readFileSync(tmpOut);
  } catch {
    return rawBuf;
  } finally {
    if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn);
    if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
  }
}

function buildHeroSvg(engine, {
  bgBuf,
  monoFontBuf,
  sansFontBuf,
  shapeName = 'jequitiba',
  shapeScale = 1.88,
  channelTag = 'CH 01 · SP',
  signal = 'beacon',
  ariaLabel = "niaev — Tiago, web developer from São Paulo, Brazil"
}) {
  const styles = createStyleRegistry();
  const frames = 36;
  const duration = 5.0;
  const holdPct = ((100 / frames) + 0.05).toFixed(3);

  const holoFrames = renderSpinFrames(engine, styles, shapeName, {
    size: 90,
    scale: shapeScale,
    frames,
    duration,
    vhs: false
  });

  const bgB64 = bgBuf.toString('base64');
  const monoB64 = monoFontBuf.toString('base64');
  const sansB64 = sansFontBuf.toString('base64');

  // Anchor coordinates from niaev.github.io/public/css/site.css
  const beaconX = (900 * 0.7194).toFixed(1);
  const beaconY = (360 * 0.097).toFixed(1);
  const moonX = (900 * 0.8041).toFixed(1);
  const moonY = (360 * 0.1791).toFixed(1);

  const signalDefs = signal === 'moon'
    ? `  <radialGradient id="moonGlow" cx="50%" cy="50%" r="50%">
    <stop offset="0%" stop-color="#e3f4ff" stop-opacity=".42"/>
    <stop offset="55%" stop-color="#8bccf4" stop-opacity=".18"/>
    <stop offset="100%" stop-color="#8bccf4" stop-opacity="0"/>
  </radialGradient>`
    : `  <radialGradient id="beaconGlow" cx="50%" cy="50%" r="50%">
    <stop offset="0%" stop-color="#ff9583" stop-opacity=".95"/>
    <stop offset="45%" stop-color="#ff6b57" stop-opacity=".45"/>
    <stop offset="100%" stop-color="#ff6b57" stop-opacity="0"/>
  </radialGradient>`;

  const signalCss = signal === 'moon'
    ? `.moon-glow{animation:pulse 3.6s ease-in-out infinite}.moon-ring{fill:none;stroke:#c5e8ff;stroke-width:1.1;transform-box:fill-box;transform-origin:center;animation:signal 4s ease-out infinite}@keyframes signal{0%{transform:scale(.62);opacity:.72}70%{transform:scale(1.18);opacity:0}100%{transform:scale(1.18);opacity:0}}`
    : `.beacon{animation:pulse 2.6s ease-in-out infinite}`;

  const signalReducedCss = signal === 'moon'
    ? `.cursor,.moon-glow,.moon-ring{animation:none;opacity:.55}`
    : `.cursor,.beacon{animation:none;opacity:1}`;

  const signalMarkup = signal === 'moon'
    ? `  <g>
    <circle class="moon-glow" cx="${moonX}" cy="${moonY}" r="28" fill="url(#moonGlow)"/>
    <circle class="moon-ring" cx="${moonX}" cy="${moonY}" r="23"/>
  </g>`
    : `  <g class="beacon">
    <circle cx="${beaconX}" cy="${beaconY}" r="12" fill="url(#beaconGlow)"/>
    <circle cx="${beaconX}" cy="${beaconY}" r="2.2" fill="#ffb3a6"/>
  </g>`;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 900 360" width="900" height="360" role="img" aria-label="${ariaLabel}">
<defs>
  <clipPath id="panelClip">
    <rect x="0" y="0" width="900" height="360" rx="8"/>
  </clipPath>
  <linearGradient id="fadeX" x1="0%" y1="0%" x2="100%" y2="0%">
    <stop offset="3%" stop-color="#151c22" stop-opacity="1"/>
    <stop offset="30%" stop-color="#151c22" stop-opacity=".93"/>
    <stop offset="46%" stop-color="#151c22" stop-opacity=".76"/>
    <stop offset="66%" stop-color="#151c22" stop-opacity="0"/>
  </linearGradient>
  <linearGradient id="fadeY" x1="0%" y1="100%" x2="0%" y2="0%">
    <stop offset="0%" stop-color="#0d161f" stop-opacity=".72"/>
    <stop offset="28%" stop-color="#0d161f" stop-opacity="0"/>
  </linearGradient>
  <radialGradient id="haloBg" cx="50%" cy="50%" r="50%">
    <stop offset="0%" stop-color="#07131d" stop-opacity=".92"/>
    <stop offset="52%" stop-color="#091722" stop-opacity=".76"/>
    <stop offset="86%" stop-color="#091722" stop-opacity="0"/>
  </radialGradient>
${signalDefs}
  <pattern id="crt" width="4" height="3" patternUnits="userSpaceOnUse">
    <rect y="2" width="4" height="1" fill="#060b10" fill-opacity=".22"/>
  </pattern>
  <style>
    @font-face{font-family:"IBM Plex Mono";src:url("data:font/woff2;base64,${monoB64}") format("woff2");font-weight:500;font-style:normal}
    @font-face{font-family:"Space Grotesk";src:url("data:font/woff2;base64,${sansB64}") format("woff2");font-weight:300 700;font-style:normal}
    .prompt{font:500 13.5px/1 "IBM Plex Mono",ui-monospace,SFMono-Regular,Menlo,monospace;fill:#8bccf4;letter-spacing:2.1px}
    .title{font:500 84px/1 "IBM Plex Mono",ui-monospace,SFMono-Regular,Menlo,monospace;fill:#f8f9fa;letter-spacing:-5px}
    .bio{font:400 18.5px/1.5 "Space Grotesk",-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;fill:#d1dbe1}
    .bio-strong{font-weight:600;fill:#f8f9fa}
    .tag{font:500 11.5px/1 "IBM Plex Mono",ui-monospace,SFMono-Regular,Menlo,monospace;fill:#8bccf4;letter-spacing:1.2px}
    .cursor{fill:#8bccf4;animation:blink 1.15s steps(1,end) infinite}
    ${signalCss}
    .f{opacity:0;animation:spin ${duration}s steps(1,end) infinite}
    @keyframes spin{0%{opacity:1}${holdPct}%{opacity:0}100%{opacity:0}}
    @keyframes blink{0%,54%{opacity:1}55%,100%{opacity:0}}
    @keyframes pulse{0%,100%{opacity:.28}50%{opacity:.95}}
    ${styles.toCss()}
    @media (prefers-reduced-motion:reduce){.f{animation:none;opacity:0}#f0{opacity:1}${signalReducedCss}}
  </style>
</defs>

<g clip-path="url(#panelClip)">
  <rect width="900" height="360" fill="#151c22"/>
  <image href="data:image/webp;base64,${bgB64}" x="0" y="0" width="900" height="360" preserveAspectRatio="xMidYMid slice"/>
  <rect width="900" height="360" fill="url(#fadeX)"/>
  <rect width="900" height="360" fill="url(#fadeY)"/>
  <rect width="900" height="360" fill="url(#crt)"/>

${signalMarkup}

  <text x="54" y="106" class="prompt">&gt;  WELCOME, STRANGER!</text>
  <text x="50" y="192" class="title">niaev</text>
  <rect x="292" y="182" width="33" height="9.5" rx="1" class="cursor"/>

  <text x="54" y="242" class="bio">I'm Tiago, a <tspan class="bio-strong">web developer</tspan> from São Paulo, Brazil.</text>

  <g transform="translate(54 294)">
    <rect x="0" y="-18" width="174" height="28" rx="4" fill="#192026" fill-opacity=".86" stroke="#45525c"/>
    <text x="14" y="0" class="tag">niaev.github.io ↗</text>
  </g>

  <g transform="translate(744 188)">
    <circle cx="62" cy="62" r="64" fill="url(#haloBg)"/>
    <circle cx="62" cy="62" r="55" fill="none" stroke="#8bccf4" stroke-opacity=".34" stroke-dasharray="4 4"/>
    <g transform="translate(8 8) scale(1.2)">
${holoFrames}
    </g>
    <text x="62" y="138" text-anchor="middle" class="tag" fill-opacity=".75">${channelTag}</text>
  </g>
</g>

<rect x="0.5" y="0.5" width="899" height="359" rx="8" fill="none" stroke="#45525c"/>
</svg>
`;
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  console.log('Loading niaev.github.io assets...');
  const [hologramsSrcBuf, skylineRawBuf, cantareiraRawBuf, monoFontBuf, sansFontBuf] = await Promise.all([
    loadAsset('public/js/holograms.js', ['holograms.js']),
    loadAsset('public/img/skyline.webp', ['skyline.webp']),
    loadAsset('public/img/cantareira.webp', ['cantareira.webp']),
    loadAsset('public/fonts/ibm-plex-mono-latin-500-normal.woff2', ['ibm-plex-mono-500.woff2']),
    loadAsset('public/fonts/space-grotesk-latin-wght-normal.woff2', ['space-grotesk.woff2'])
  ]);

  const engine = loadHologramsEngine(hologramsSrcBuf.toString('utf8'));
  const skylineBuf = optimizeHeroImageWebp(skylineRawBuf, 'skyline');
  const cantareiraBuf = optimizeHeroImageWebp(cantareiraRawBuf, 'cantareira');

  const heroSvg = buildHeroSvg(engine, {
    bgBuf: skylineBuf,
    monoFontBuf,
    sansFontBuf,
    shapeName: 'jequitiba',
    shapeScale: 1.88,
    channelTag: 'CH 01 · SP',
    signal: 'beacon',
    ariaLabel: "niaev — Tiago, web developer from São Paulo, Brazil (CH 01 · São Paulo)"
  });
  const heroPath = path.join(OUT_DIR, 'hero.svg');
  fs.writeFileSync(heroPath, heroSvg, 'utf8');
  console.log(`Wrote ${path.relative(ROOT, heroPath)} (${(Buffer.byteLength(heroSvg) / 1024).toFixed(1)} KB)`);

  const heroCh02Svg = buildHeroSvg(engine, {
    bgBuf: cantareiraBuf,
    monoFontBuf,
    sansFontBuf,
    shapeName: 'araucaria',
    shapeScale: 1.82,
    channelTag: 'CH 02 · CANTAREIRA',
    signal: 'moon',
    ariaLabel: "niaev — Tiago, web developer from São Paulo, Brazil (CH 02 · Cantareira)"
  });
  const heroCh02Path = path.join(OUT_DIR, 'hero-ch02.svg');
  fs.writeFileSync(heroCh02Path, heroCh02Svg, 'utf8');
  console.log(`Wrote ${path.relative(ROOT, heroCh02Path)} (${(Buffer.byteLength(heroCh02Svg) / 1024).toFixed(1)} KB)`);

  for (const cfg of SKILL_SHAPES) {
    const svg = buildSkillTileSvg(engine, cfg);
    const outPath = path.join(OUT_DIR, `holo-${cfg.name}.svg`);
    fs.writeFileSync(outPath, svg, 'utf8');
    console.log(`Wrote ${path.relative(ROOT, outPath)} (${(Buffer.byteLength(svg) / 1024).toFixed(1)} KB)`);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
