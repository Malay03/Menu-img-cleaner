/**
 * Runs the TypeScript port on a folder of JPEGs and compares with the Python outputs.
 *   npx tsx scripts/test-parity.ts <inputDir> <pythonOutputDir> <jsOutputDir>
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { removeRedBox, type RGBImage } from '../src/lib/boxremover.ts';

const require = createRequire(import.meta.url);
const [inDir, pyDir, outDir] = process.argv.slice(2);
fs.mkdirSync(outDir, { recursive: true });

const cv = await require('@techstark/opencv-js');

function toRGB(d: Uint8Array, w: number, h: number): RGBImage {
  const out = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) { out[i * 3] = d[i * 4]; out[i * 3 + 1] = d[i * 4 + 1]; out[i * 3 + 2] = d[i * 4 + 2]; }
  return { width: w, height: h, data: out };
}

let agree = 0, disagree = 0, totalMs = 0;
const files = fs.readdirSync(inDir).filter(f => /\.jpe?g$/i.test(f)).sort();
for (const f of files) {
  const j = jpeg.decode(fs.readFileSync(path.join(inDir, f)), { useTArray: true, formatAsRGBA: true });
  const img = toRGB(j.data, j.width, j.height);
  const t = Date.now();
  const res = removeRedBox(cv, img);
  const ms = Date.now() - t; totalMs += ms;

  const stem = f.replace(/\.[^.]+$/, '');
  const png = new PNG({ width: img.width, height: img.height });
  for (let i = 0; i < img.width * img.height; i++) {
    png.data[i * 4] = res.image.data[i * 3]; png.data[i * 4 + 1] = res.image.data[i * 3 + 1];
    png.data[i * 4 + 2] = res.image.data[i * 3 + 2]; png.data[i * 4 + 3] = 255;
  }
  fs.writeFileSync(path.join(outDir, stem + '.png'), PNG.sync.write(png));

  // Compare to the Python result: did both change the photo, and how far apart are they?
  const py = PNG.sync.read(fs.readFileSync(path.join(pyDir, stem + '.png')));
  let pyChanged = 0, diffSum = 0, diffN = 0;
  for (let i = 0; i < img.width * img.height; i++) {
    let pc = 0, dd = 0;
    for (let c = 0; c < 3; c++) {
      pc = Math.max(pc, Math.abs(py.data[i * 4 + c] - img.data[i * 3 + c]));
      dd += Math.abs(py.data[i * 4 + c] - res.image.data[i * 3 + c]);
    }
    if (pc > 12) pyChanged++;
    if (pc > 12 || Math.abs(res.image.data[i * 3] - img.data[i * 3]) > 12) { diffSum += dd / 3; diffN++; }
  }
  const pyRemoved = pyChanged > 0.003 * img.width * img.height;
  const same = pyRemoved === res.removed;
  same ? agree++ : disagree++;
  console.log(`${same ? 'OK  ' : 'DIFF'} js=${res.removed ? 'removed' : 'clean  '} py=${pyRemoved ? 'removed' : 'clean  '} ` +
    `meanDiffInChangedArea=${diffN ? (diffSum / diffN).toFixed(1) : '-'} ${ms}ms  ${f}`);
}
console.log(`\nagree ${agree}/${files.length}, disagree ${disagree}, avg ${Math.round(totalMs / files.length)} ms/image`);
