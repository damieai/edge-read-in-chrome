// Bundles the extension's entry points and copies static files:
//   node scripts/build.mjs [--watch]     -> dist/, the extension as it is installed
// The end-to-end tests call buildExtension() for a copy of their own (see test/e2e/helpers.mjs).
import { build, context } from 'esbuild';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { deflateSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// [source, bundle, format]
const ENTRIES = [
  ['src/background/service-worker.js', 'service-worker.js', 'esm'],
  ['src/offscreen/main.js', 'offscreen.js', 'iife'],
  ['src/content/main.js', 'content.js', 'iife'],
  ['src/content/stub.js', 'stub.js', 'iife'],
  ['src/popup/main.js', 'unavailable.js', 'iife'],
  ['src/options/main.js', 'options.js', 'iife'],
];
// [source, copy]
const STATICS = [
  ['manifest.json', 'manifest.json'],
  ['_locales', '_locales'],
  ['src/offscreen/offscreen.html', 'offscreen.html'],
  ['src/popup/unavailable.html', 'unavailable.html'],
  ['src/options/options.html', 'options.html'],
  ['src/content/content.css', 'content.css'],
];

// ---- icon: rounded blue tile with a white speaker and two sound waves, drawn with signed distance functions
function crc32(buf) {
  let c, crc = ~0;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return ~crc >>> 0;
}
function png(size, rgba) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
function icon(size) {
  const ss = 4, out = Buffer.alloc(size * size * 4);
  const inTile = (x, y) => { const r = 0.22, qx = Math.abs(x - 0.5) - (0.5 - r), qy = Math.abs(y - 0.5) - (0.5 - r); return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r <= 0; };
  const inSpeaker = (x, y) => {
    if (x >= 0.17 && x <= 0.31 && y >= 0.39 && y <= 0.61) return true; // box
    if (x >= 0.31 && x <= 0.47) { const t = (x - 0.31) / 0.16, half = 0.11 + t * 0.15; return Math.abs(y - 0.5) <= half; } // cone
    return false;
  };
  const inWave = (x, y, radius) => { const dx = x - 0.47, dy = y - 0.5, d = Math.hypot(dx, dy); return dx > 0 && Math.abs(d - radius) <= 0.035 && Math.abs(dy) <= dx * 1.15; };
  for (let py = 0; py < size; py++) for (let px = 0; px < size; px++) {
    let a = 0, w = 0;
    for (let sy = 0; sy < ss; sy++) for (let sx = 0; sx < ss; sx++) {
      const x = (px + (sx + 0.5) / ss) / size, y = (py + (sy + 0.5) / ss) / size;
      if (!inTile(x, y)) continue;
      a++;
      if (inSpeaker(x, y) || inWave(x, y, 0.17) || inWave(x, y, 0.31)) w++;
    }
    const n = ss * ss, i = (py * size + px) * 4;
    if (!a) continue;
    const wf = w / a, t = py / size;
    const bg = [Math.round(20 + 14 * t), Math.round(118 - 22 * t), Math.round(228 - 20 * t)];
    out[i] = Math.round(bg[0] * (1 - wf) + 255 * wf);
    out[i + 1] = Math.round(bg[1] * (1 - wf) + 255 * wf);
    out[i + 2] = Math.round(bg[2] * (1 - wf) + 255 * wf);
    out[i + 3] = Math.round((a / n) * 255);
  }
  return png(size, out);
}

/**
 * @param {object} [options]
 * @param {string} [options.outdir] where the extension is written (emptied first)
 * @param {boolean} [options.test] a build for the end-to-end tests: it exposes a few internals to them
 * @param {string} [options.ttsOrigin] talk to this origin instead of the real speech service (tests)
 * @param {boolean} [options.watch] rebuild the bundles when a source file changes
 * @param {boolean} [options.quiet]
 */
export async function buildExtension({ outdir = path.join(root, 'dist'), test = false, ttsOrigin = '', watch = false, quiet = false } = {}) {
  await rm(outdir, { recursive: true, force: true });
  await mkdir(path.join(outdir, 'icons'), { recursive: true });
  for (const [from, to] of STATICS) await cp(path.join(root, from), path.join(outdir, to), { recursive: true });
  for (const s of [16, 32, 48, 128]) await writeFile(path.join(outdir, `icons/icon${s}.png`), icon(s));

  const common = {
    bundle: true, target: 'chrome116', logLevel: quiet ? 'warning' : 'info', legalComments: 'inline', sourcemap: false, loader: { '.css': 'text' },
    define: { __ERA_TEST__: JSON.stringify(test), __ERA_TTS_ORIGIN__: JSON.stringify(ttsOrigin) },
  };
  const entries = ENTRIES.map(([from, to, format]) => ({ ...common, entryPoints: [path.join(root, from)], outfile: path.join(outdir, to), format }));
  if (watch) {
    for (const e of entries) (await context(e)).watch();
    console.log('watching… (static files are copied once at start)');
  } else {
    await Promise.all(entries.map((e) => build(e)));
  }
  return outdir;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await buildExtension({ watch: process.argv.includes('--watch') });
}
