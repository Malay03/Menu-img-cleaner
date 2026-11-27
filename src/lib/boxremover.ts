/**
 * Finds the red Zomato prop box in a food photo and paints it out with matching background.
 * Port of the Python/OpenCV version. Works on RGB pixel buffers so it runs both in a
 * browser Web Worker and in Node (for tests). The OpenCV.js instance is passed in.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
type CV = any;

export interface RGBImage { width: number; height: number; data: Uint8Array } // RGB, 3 bytes per pixel

export interface ProcessResult { image: RGBImage; removed: boolean }

export function removeRedBox(cv: CV, img: RGBImage): ProcessResult {
  const ops = new Ops(cv);
  try {
    const box = findBox(ops, img);
    if (!box) return { image: img, removed: false };
    const { mask, bg } = buildMask(ops, img, box.hull, box.short);
    return { image: fill(ops, img, mask, bg), removed: true };
  } finally {
    ops.cleanup();
  }
}

/* ------------------------------------------------------------------ */
/* Thin helpers over OpenCV.js working on plain typed arrays           */
/* ------------------------------------------------------------------ */
class Ops {
  private mats: any[] = [];
  constructor(public cv: CV) {}
  track<T>(m: T): T { this.mats.push(m); return m; }
  cleanup() { for (const m of this.mats) { try { m.delete(); } catch { /* already freed */ } } this.mats = []; }

  matU8(data: Uint8Array, w: number, h: number, ch = 1) {
    const m = this.track(new this.cv.Mat(h, w, ch === 1 ? this.cv.CV_8UC1 : this.cv.CV_8UC3));
    m.data.set(data);
    return m;
  }
  matF32(data: Float32Array, w: number, h: number, ch = 1) {
    const t = ch === 1 ? this.cv.CV_32FC1 : this.cv.CV_32FC3;
    const m = this.track(new this.cv.Mat(h, w, t));
    m.data32F.set(data);
    return m;
  }
  kernel(kw: number, kh = kw, ellipse = false) {
    const cv = this.cv;
    return this.track(cv.getStructuringElement(ellipse ? cv.MORPH_ELLIPSE : cv.MORPH_RECT, new cv.Size(kw, kh)));
  }
  /** Binary dilation, run only on the bounding box of the set pixels (big speed-up for large kernels). */
  dilate(mask: Uint8Array, w: number, h: number, k: number, ellipse = false): Uint8Array {
    const cv = this.cv;
    let x0 = w, x1 = -1, y0 = h, y1 = -1;
    for (let y = 0; y < h; y++) {
      const row = y * w;
      let first = -1, last = -1;
      for (let x = 0; x < w; x++) if (mask[row + x]) { if (first < 0) first = x; last = x; }
      if (first >= 0) { if (y < y0) y0 = y; y1 = y; if (first < x0) x0 = first; if (last > x1) x1 = last; }
    }
    const out = new Uint8Array(w * h);
    if (x1 < 0) return out;
    const r = (k >> 1) + 1;
    const cx0 = Math.max(0, x0 - r), cx1 = Math.min(w - 1, x1 + r), cy0 = Math.max(0, y0 - r), cy1 = Math.min(h - 1, y1 + r);
    const cw = cx1 - cx0 + 1, ch = cy1 - cy0 + 1;
    const crop = new Uint8Array(cw * ch);
    for (let y = 0; y < ch; y++) crop.set(mask.subarray((y + cy0) * w + cx0, (y + cy0) * w + cx0 + cw), y * cw);
    const src = new cv.Mat(ch, cw, cv.CV_8UC1), dst = new cv.Mat();
    const kern = cv.getStructuringElement(ellipse ? cv.MORPH_ELLIPSE : cv.MORPH_RECT, new cv.Size(k, k));
    try {
      src.data.set(crop);
      cv.dilate(src, dst, kern);
      const d = dst.data as Uint8Array;
      for (let y = 0; y < ch; y++) out.set(d.subarray(y * cw, y * cw + cw), (y + cy0) * w + cx0);
    } finally { src.delete(); dst.delete(); kern.delete(); }
    return out;
  }
  morph(mask: Uint8Array, w: number, h: number, op: number, k: number): Uint8Array {
    const cv = this.cv;
    const src = this.matU8(mask, w, h), dst = this.track(new cv.Mat());
    cv.morphologyEx(src, dst, op, this.kernel(k));
    return new Uint8Array(dst.data);
  }
  blurU8(data: Uint8Array, w: number, h: number, ch: number, sigma: number): Uint8Array {
    const cv = this.cv;
    const src = this.matU8(data, w, h, ch), dst = this.track(new cv.Mat());
    cv.GaussianBlur(src, dst, new cv.Size(0, 0), sigma, sigma, cv.BORDER_DEFAULT);
    return new Uint8Array(dst.data);
  }
  blurF32(data: Float32Array, w: number, h: number, ch: number, sigma: number): Float32Array {
    const cv = this.cv;
    const src = this.matF32(data, w, h, ch), dst = this.track(new cv.Mat());
    cv.GaussianBlur(src, dst, new cv.Size(0, 0), sigma, sigma, cv.BORDER_DEFAULT);
    return new Float32Array(dst.data32F);
  }
  resizeF32(data: Float32Array, w: number, h: number, ch: number, nw: number, nh: number, interp: number): Float32Array {
    const cv = this.cv;
    const src = this.matF32(data, w, h, ch), dst = this.track(new cv.Mat());
    cv.resize(src, dst, new cv.Size(nw, nh), 0, 0, interp);
    return new Float32Array(dst.data32F);
  }
  components(mask: Uint8Array, w: number, h: number) {
    const cv = this.cv;
    const src = this.matU8(mask, w, h);
    const labels = this.track(new cv.Mat()), stats = this.track(new cv.Mat()), cents = this.track(new cv.Mat());
    const n: number = cv.connectedComponentsWithStats(src, labels, stats, cents, 8, cv.CV_32S);
    return { n, labels: new Int32Array(labels.data32S), stats: new Int32Array(stats.data32S), cents: new Float64Array(cents.data64F) };
  }
  /** External contours of a mask → convex hull of the largest (or of all points). */
  hull(mask: Uint8Array, w: number, h: number, allPoints: boolean): { hull: any; area: number } | null {
    const cv = this.cv;
    const src = this.matU8(mask, w, h);
    const contours = this.track(new cv.MatVector()), hier = this.track(new cv.Mat());
    cv.findContours(src, contours, hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
    if (contours.size() === 0) return null;
    let pts: any;
    if (allPoints) {
      const all: number[] = [];
      for (let i = 0; i < contours.size(); i++) {
        const c = contours.get(i); all.push(...c.data32S); c.delete();
      }
      pts = this.track(cv.matFromArray(all.length / 2, 1, cv.CV_32SC2, all));
    } else {
      let best = -1, bestA = -1;
      for (let i = 0; i < contours.size(); i++) {
        const c = contours.get(i); const a = cv.contourArea(c); if (a > bestA) { bestA = a; best = i; } c.delete();
      }
      pts = this.track(contours.get(best));
    }
    const hull = this.track(new cv.Mat());
    cv.convexHull(pts, hull, false, true);
    return { hull, area: cv.contourArea(hull) };
  }
  fillHull(hull: any, w: number, h: number): Uint8Array {
    const cv = this.cv;
    const dst = this.track(cv.Mat.zeros(h, w, cv.CV_8UC1));
    const v = this.track(new cv.MatVector()); v.push_back(hull);
    cv.fillPoly(dst, v, new cv.Scalar(1));
    return new Uint8Array(dst.data);
  }
}

/* ------------------------------------------------------------------ */
/* Small numeric helpers                                               */
/* ------------------------------------------------------------------ */
function toHSV(ops: Ops, img: RGBImage): Uint8Array {
  const cv = ops.cv;
  const src = ops.matU8(img.data, img.width, img.height, 3), dst = ops.track(new cv.Mat());
  cv.cvtColor(src, dst, cv.COLOR_RGB2HSV);
  return new Uint8Array(dst.data);
}

/** numpy-style median of uint8-valued samples (averages the two middle values). */
function medianFromHist(hist: Uint32Array, count: number): number {
  if (count === 0) return 0;
  const lo = Math.floor((count - 1) / 2), hi = Math.floor(count / 2);
  let acc = 0, vlo = -1, vhi = -1;
  for (let v = 0; v < hist.length; v++) {
    acc += hist[v];
    if (vlo < 0 && acc > lo) vlo = v;
    if (acc > hi) { vhi = v; break; }
  }
  return (vlo + vhi) / 2;
}

/** Per-channel median of a 1- or 3-channel uint8-valued buffer over pixels where sel != 0. */
function maskedMedian(data: ArrayLike<number>, ch: number, sel: Uint8Array): number[] {
  const hists = Array.from({ length: ch }, () => new Uint32Array(256));
  let count = 0;
  for (let i = 0; i < sel.length; i++) {
    if (!sel[i]) continue;
    count++;
    for (let c = 0; c < ch; c++) hists[c][Math.max(0, Math.min(255, Math.round(data[i * ch + c])))]++;
  }
  return hists.map(hh => medianFromHist(hh, count));
}

function channel(data: Uint8Array, ch: number, c: number): Uint8Array {
  const out = new Uint8Array(data.length / ch);
  for (let i = 0; i < out.length; i++) out[i] = data[i * ch + c];
  return out;
}

function mulberry32(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ------------------------------------------------------------------ */
/* 1. Detect the box                                                   */
/* ------------------------------------------------------------------ */
function findBox(ops: Ops, img: RGBImage): { hull: Uint8Array; short: number } | null {
  const { width: w, height: h } = img;
  const N = w * h;
  const hsv = toHSV(ops, img);
  let red: Uint8Array = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    const H = hsv[i * 3], S = hsv[i * 3 + 1], V = hsv[i * 3 + 2];
    red[i] = (H <= 8 || H >= 172) && S > 140 && V > 140 ? 1 : 0;
  }
  red = ops.morph(red, w, h, ops.cv.MORPH_CLOSE, 5);
  const { n, labels, stats, cents } = ops.components(red, w, h);
  const S = channel(hsv, 3, 1), V = channel(hsv, 3, 2);
  let best: { a: number; hull: Uint8Array; short: number } | null = null;
  for (let i = 1; i < n; i++) {
    const x = stats[i * 5], y = stats[i * 5 + 1], bw = stats[i * 5 + 2], bh = stats[i * 5 + 3], a = stats[i * 5 + 4];
    if (a < 0.008 * N || a > 0.08 * N) continue;
    if (cents[i * 2] > 0.5 * w) continue;
    if (x <= 2 || y <= 2 || x + bw >= w - 2 || y + bh >= h - 2) continue;
    const comp = new Uint8Array(N);
    for (let p = 0; p < N; p++) if (labels[p] === i) comp[p] = 1;
    const hr = ops.hull(comp, w, h, false);
    if (!hr || hr.area === 0 || a / hr.area < 0.6) continue;
    const hm = ops.fillHull(hr.hull, w, h);
    const d31 = ops.dilate(hm, w, h, 31), d15 = ops.dilate(hm, w, h, 15);
    const ring = new Uint8Array(N);
    for (let p = 0; p < N; p++) ring[p] = d31[p] && !d15[p] ? 1 : 0;
    const [rs] = maskedMedian(S, 1, ring), [rv] = maskedMedian(V, 1, ring);
    if (rs > 70 || rs < 12 || rv < 130) continue;
    if (!best || a > best.a) best = { a, hull: hm, short: Math.min(bw, bh) };
  }
  return best ? { hull: best.hull, short: best.short } : null;
}

/* ------------------------------------------------------------------ */
/* 2. Build the full mask: red top + silver side + shadow, minus other  */
/*    objects (plates, cups, food) that must not be touched            */
/* ------------------------------------------------------------------ */
function buildMask(ops: Ops, img: RGBImage, hm: Uint8Array, short: number): { mask: Uint8Array; bg: number[] } {
  const cv = ops.cv;
  const { width: w, height: h, data } = img;
  const N = w * h;
  const blur = ops.blurU8(data, w, h, 3, 1.5);
  const hsv = toHSV(ops, img);
  const g = Math.max(15, Math.floor(short * 0.35)) | 1;
  const zone = ops.dilate(hm, w, h, 2 * g + 1, true);
  const zd = ops.dilate(zone, w, h, 21);
  const ring = new Uint8Array(N);
  for (let p = 0; p < N; p++) ring[p] = zd[p] && !zone[p] ? 1 : 0;
  const med = maskedMedian(blur, 3, ring);
  const medMax = Math.max(...med);

  let side: Uint8Array = new Uint8Array(N);
  for (let p = 0; p < N; p++) {
    if (!zone[p]) continue;
    const d0 = blur[p * 3] - med[0], d1 = blur[p * 3 + 1] - med[1], d2 = blur[p * 3 + 2] - med[2];
    const dist = Math.sqrt(d0 * d0 + d1 * d1 + d2 * d2);
    const Sv = hsv[p * 3 + 1], Vv = hsv[p * 3 + 2];
    const silver = dist > 22 && Vv > medMax - 25 && Sv < 90;
    const shadow = dist > 15 && Vv < medMax - 8 && Vv > medMax - 70 && Sv < 110;
    side[p] = silver || shadow ? 1 : 0;
  }
  side = ops.morph(side, w, h, cv.MORPH_OPEN, 3);

  // grow the red top into connected side/shadow pixels
  let grown = hm.slice();
  const iters = Math.floor(g / 4) + 2;
  for (let it = 0; it < iters; it++) {
    const d = ops.dilate(grown, w, h, 9);
    for (let p = 0; p < N; p++) if (d[p] && side[p]) grown[p] = 1;
  }
  const hr = ops.hull(grown, w, h, true);
  let m = hr ? ops.fillHull(hr.hull, w, h) : hm.slice();

  const k = Math.max(11, Math.floor(0.016 * Math.max(h, w))) | 1;
  m = ops.dilate(m, w, h, k);
  const sh = m.slice();
  const shifts: [number, number][] = [[k, k], [k, -k], [k, 0], [0, -k], [0, k], [Math.floor(k / 2), k]];
  for (const [dy, dx] of shifts) {
    for (let y = 0; y < h; y++) {
      const sy = y - dy; if (sy < 0 || sy >= h) continue;
      for (let x = 0; x < w; x++) {
        const sx = x - dx; if (sx < 0 || sx >= w) continue;
        if (m[sy * w + sx]) sh[y * w + x] = 1;
      }
    }
  }
  m = ops.dilate(sh, w, h, k);

  // protect large dark objects (plates)
  const vBlur = ops.blurU8(channel(hsv, 3, 2), w, h, 1, 2);
  const dark = new Uint8Array(N);
  for (let p = 0; p < N; p++) dark[p] = vBlur[p] < 80 ? 1 : 0;
  let prot: Uint8Array = new Uint8Array(N);
  {
    const { n, labels, stats } = ops.components(dark, w, h);
    const big = new Uint8Array(n);
    for (let i = 1; i < n; i++) if (stats[i * 5 + 4] > 0.02 * N) big[i] = 1;
    for (let p = 0; p < N; p++) if (big[labels[p]]) prot[p] = 1;
  }
  // protect any sizeable non-background object that does not touch the red top
  {
    const full = ops.blurU8(data, w, h, 3, 2);
    const nonbg = new Uint8Array(N);
    for (let p = 0; p < N; p++) {
      const d0 = full[p * 3] - med[0], d1 = full[p * 3 + 1] - med[1], d2 = full[p * 3 + 2] - med[2];
      nonbg[p] = Math.sqrt(d0 * d0 + d1 * d1 + d2 * d2) > 30 ? 1 : 0;
    }
    const { n, labels, stats } = ops.components(nonbg, w, h);
    const hmD = ops.dilate(hm, w, h, 7);
    let harea = 0; for (let p = 0; p < N; p++) harea += hm[p];
    const touches = new Uint8Array(n);
    for (let p = 0; p < N; p++) if (hmD[p] && labels[p] > 0) touches[labels[p]] = 1;
    const protect = new Uint8Array(n);
    for (let i = 1; i < n; i++) if (stats[i * 5 + 4] >= 0.3 * harea && !touches[i]) protect[i] = 1;
    for (let p = 0; p < N; p++) if (protect[labels[p]]) prot[p] = 1;
  }
  prot = ops.dilate(prot, w, h, 7);
  for (let p = 0; p < N; p++) if (prot[p]) m[p] = 0;
  return { mask: m, bg: med };
}

/* ------------------------------------------------------------------ */
/* 3. Fill the masked area with a smooth, grained background            */
/* ------------------------------------------------------------------ */
function pushPull(ops: Ops, val: Float32Array, wt: Float32Array, w: number, h: number): Float32Array {
  let minW = Infinity; for (let i = 0; i < wt.length; i++) if (wt[i] < minW) minW = wt[i];
  if (Math.min(w, h) <= 2 || minW > 0) return val;
  const nw = Math.max(1, Math.floor(w / 2)), nh = Math.max(1, Math.floor(h / 2));
  const vw = new Float32Array(val.length);
  for (let i = 0; i < wt.length; i++) for (let c = 0; c < 3; c++) vw[i * 3 + c] = val[i * 3 + c] * wt[i];
  const v2 = ops.resizeF32(vw, w, h, 3, nw, nh, ops.cv.INTER_AREA);
  const w2 = ops.resizeF32(wt, w, h, 1, nw, nh, ops.cv.INTER_AREA);
  const v2n = new Float32Array(v2.length), w2b = new Float32Array(w2.length);
  for (let i = 0; i < w2.length; i++) {
    const d = Math.max(w2[i], 1e-6);
    for (let c = 0; c < 3; c++) v2n[i * 3 + c] = v2[i * 3 + c] / d;
    w2b[i] = w2[i] > 1e-3 ? 1 : 0;
  }
  const c = pushPull(ops, v2n, w2b, nw, nh);
  const up = ops.blurF32(ops.resizeF32(c, nw, nh, 3, w, h, ops.cv.INTER_LINEAR), w, h, 3, 1.2);
  const out = new Float32Array(val.length);
  for (let i = 0; i < wt.length; i++) for (let ch = 0; ch < 3; ch++)
    out[i * 3 + ch] = val[i * 3 + ch] * wt[i] + up[i * 3 + ch] * (1 - wt[i]);
  return out;
}

function fill(ops: Ops, img: RGBImage, mask: Uint8Array, bg: number[]): RGBImage {
  const { width: w, height: h, data } = img;
  let x0 = w, x1 = -1, y0 = h, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (mask[y * w + x]) {
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  if (x1 < 0) return img;
  const pad = Math.floor(Math.max(x1 - x0, y1 - y0) * 0.4) + 20;
  const cx0 = Math.max(0, x0 - pad), cx1 = Math.min(w, x1 + pad), cy0 = Math.max(0, y0 - pad), cy1 = Math.min(h, y1 + pad);
  const cw = cx1 - cx0, ch = cy1 - cy0, CN = cw * ch;

  const crop = new Float32Array(CN * 3), m = new Uint8Array(CN);
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
    const si = (y + cy0) * w + (x + cx0), di = y * cw + x;
    m[di] = mask[si];
    for (let c = 0; c < 3; c++) crop[di * 3 + c] = data[si * 3 + c];
  }
  const md5 = ops.dilate(m, cw, ch, 5);
  // background colour measured around the whole box zone (robust when food sits right next to the box)
  const med = bg;

  const raw = ops.blurF32(crop, cw, ch, 3, 1.5);
  let known: Float32Array = new Float32Array(CN);
  for (let i = 0; i < CN; i++) {
    const d0 = raw[i * 3] - med[0], d1 = raw[i * 3 + 1] - med[1], d2 = raw[i * 3 + 2] - med[2];
    known[i] = !md5[i] && Math.sqrt(d0 * d0 + d1 * d1 + d2 * d2) < 30 ? 1 : 0;
  }
  const ck = new Float32Array(CN * 3);
  for (let i = 0; i < CN; i++) for (let c = 0; c < 3; c++) ck[i * 3 + c] = crop[i * 3 + c] * known[i];
  const nb = ops.blurF32(ck, cw, ch, 3, 4), nwt = ops.blurF32(known, cw, ch, 1, 4);
  const blur = new Float32Array(CN * 3);
  for (let i = 0; i < CN; i++) {
    const d = Math.max(nwt[i], 1e-4);
    for (let c = 0; c < 3; c++) blur[i * 3 + c] = nb[i * 3 + c] / d;
    known[i] = known[i] * (nwt[i] > 0.3 ? 1 : 0);
  }

  let low = pushPull(ops, blur, known, cw, ch);
  for (let it = 0; it < 3; it++) {
    const sm = ops.blurF32(low, cw, ch, 3, 6);
    const nl = new Float32Array(CN * 3);
    for (let i = 0; i < CN; i++) for (let c = 0; c < 3; c++)
      nl[i * 3 + c] = blur[i * 3 + c] * known[i] + sm[i * 3 + c] * (1 - known[i]);
    low = nl;
  }

  // grain level from the real background around the hole
  const sum = [0, 0, 0], sq = [0, 0, 0]; let cnt = 0;
  for (let i = 0; i < CN; i++) if (known[i] > 0) {
    cnt++;
    for (let c = 0; c < 3; c++) { const v = crop[i * 3 + c] - blur[i * 3 + c]; sum[c] += v; sq[c] += v * v; }
  }
  const sd = [0, 1, 2].map(c => cnt ? Math.min(6, Math.max(0, Math.sqrt(Math.max(0, sq[c] / cnt - (sum[c] / cnt) ** 2)))) : 0);
  const rnd = mulberry32(12345);
  let noise: Float32Array = new Float32Array(CN);
  for (let i = 0; i < CN; i += 2) {
    const u = Math.max(rnd(), 1e-12), v = rnd();
    const r = Math.sqrt(-2 * Math.log(u));
    noise[i] = r * Math.cos(2 * Math.PI * v);
    if (i + 1 < CN) noise[i + 1] = r * Math.sin(2 * Math.PI * v);
  }
  noise = ops.blurF32(noise, cw, ch, 1, 0.7);
  let nm = 0, nsq = 0; for (let i = 0; i < CN; i++) { nm += noise[i]; nsq += noise[i] * noise[i]; }
  nm /= CN; const nstd = Math.sqrt(Math.max(0, nsq / CN - nm * nm)) + 1e-6;

  const mf = new Float32Array(CN); for (let i = 0; i < CN; i++) mf[i] = m[i];
  const alpha = ops.blurF32(mf, cw, ch, 1, 3);

  const out = new Uint8Array(data);
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
    const i = y * cw + x, a = Math.min(1, Math.max(0, alpha[i] * 1.5));
    if (a <= 0) continue;
    const di = (y + cy0) * w + (x + cx0);
    const nz = noise[i] / nstd;
    for (let c = 0; c < 3; c++) {
      const synth = low[i * 3 + c] + nz * sd[c] * 0.55;
      const v = crop[i * 3 + c] * (1 - a) + synth * a;
      out[di * 3 + c] = Math.min(255, Math.max(0, Math.floor(v)));
    }
  }
  return { width: w, height: h, data: out };
}
