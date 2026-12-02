// Bundles the extension's entry points into dist/ and copies static files.
import { build, context } from 'esbuild';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const watch = process.argv.includes('--watch');

const common = { bundle: true, target: 'chrome116', logLevel: 'info', legalComments: 'inline', sourcemap: false, loader: { '.css': 'text' } };
const entries = [
  { entryPoints: [path.join(root, 'src/background/service-worker.js')], outfile: path.join(dist, 'service-worker.js'), format: 'esm' },
  { entryPoints: [path.join(root, 'src/offscreen/main.js')], outfile: path.join(dist, 'offscreen.js'), format: 'iife' },
  { entryPoints: [path.join(root, 'src/content/main.js')], outfile: path.join(dist, 'content.js'), format: 'iife' },
  { entryPoints: [path.join(root, 'src/popup/main.js')], outfile: path.join(dist, 'unavailable.js'), format: 'iife' },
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

async function statics() {
  await mkdir(path.join(dist, 'icons'), { recursive: true });
  await cp(path.join(root, 'manifest.json'), path.join(dist, 'manifest.json'));
  await cp(path.join(root, 'src/offscreen/offscreen.html'), path.join(dist, 'offscreen.html'));
  await cp(path.join(root, 'src/popup/unavailable.html'), path.join(dist, 'unavailable.html'));
  await cp(path.join(root, 'src/content/content.css'), path.join(dist, 'content.css'));
  for (const s of [16, 32, 48, 128]) await writeFile(path.join(dist, `icons/icon${s}.png`), icon(s));
}

await rm(dist, { recursive: true, force: true });
await statics();
if (watch) {
  for (const e of entries) (await context({ ...common, ...e })).watch();
  console.log('watching… (static files are copied once at start)');
} else {
  await Promise.all(entries.map((e) => build({ ...common, ...e })));
}
