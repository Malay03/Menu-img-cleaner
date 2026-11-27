/// <reference lib="webworker" />
/* Image worker: decodes a photo, removes the red box, encodes the result + thumbnails. */
import cvModule from '@techstark/opencv-js';
import { removeRedBox } from './boxremover';

export type WorkerRequest =
  | { kind: 'process'; id: number; bytes: ArrayBuffer; type: string; quality: number }
  | { kind: 'encode'; id: number; bytes: ArrayBuffer; type: string; quality: number };

export type WorkerResponse =
  | { kind: 'ready' }
  | { kind: 'done'; id: number; removed: boolean; output: Blob; thumbBefore: Blob; thumbAfter: Blob }
  | { kind: 'encoded'; id: number; output: Blob }
  | { kind: 'error'; id: number; message: string };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let cvPromise: Promise<any> | null = null;
function getCv() {
  if (!cvPromise) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const m: any = cvModule;
    cvPromise = m instanceof Promise ? m
      : m?.Mat ? Promise.resolve(m)
      : new Promise(res => { m.onRuntimeInitialized = () => res(m); });
  }
  return cvPromise;
}

const post = (msg: WorkerResponse) => (self as unknown as Worker).postMessage(msg);

async function decode(bytes: ArrayBuffer): Promise<ImageData> {
  const bmp = await createImageBitmap(new Blob([bytes]));
  const c = new OffscreenCanvas(bmp.width, bmp.height);
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  return ctx.getImageData(0, 0, c.width, c.height);
}

function encode(img: ImageData, type: string, quality: number, maxSide = 0): Promise<Blob> {
  let w = img.width, h = img.height;
  const src = new OffscreenCanvas(w, h);
  src.getContext('2d')!.putImageData(img, 0, 0);
  if (maxSide && Math.max(w, h) > maxSide) {
    const s = maxSide / Math.max(w, h);
    w = Math.round(w * s); h = Math.round(h * s);
    const dst = new OffscreenCanvas(w, h);
    const ctx = dst.getContext('2d')!;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, 0, 0, w, h);
    return dst.convertToBlob({ type: 'image/jpeg', quality: 0.82 });
  }
  return src.convertToBlob({ type, quality });
}

self.onmessage = async (e: MessageEvent<WorkerRequest>) => {
  const msg = e.data;
  try {
    const img = await decode(msg.bytes);
    if (msg.kind === 'encode') {
      post({ kind: 'encoded', id: msg.id, output: await encode(img, msg.type, msg.quality) });
      return;
    }
    const cv = await getCv();
    const n = img.width * img.height;
    const rgb = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) { rgb[i * 3] = img.data[i * 4]; rgb[i * 3 + 1] = img.data[i * 4 + 1]; rgb[i * 3 + 2] = img.data[i * 4 + 2]; }
    const res = removeRedBox(cv, { width: img.width, height: img.height, data: rgb });
    const out = new ImageData(img.width, img.height);
    for (let i = 0; i < n; i++) {
      out.data[i * 4] = res.image.data[i * 3]; out.data[i * 4 + 1] = res.image.data[i * 3 + 1];
      out.data[i * 4 + 2] = res.image.data[i * 3 + 2]; out.data[i * 4 + 3] = 255;
    }
    const [output, thumbBefore, thumbAfter] = await Promise.all([
      encode(out, msg.type, msg.quality),
      encode(img, 'image/jpeg', 0.82, 640),
      encode(out, 'image/jpeg', 0.82, 640),
    ]);
    post({ kind: 'done', id: msg.id, removed: res.removed, output, thumbBefore, thumbAfter });
  } catch (err) {
    post({ kind: 'error', id: msg.id, message: err instanceof Error ? err.message : String(err) });
  }
};

getCv().then(() => post({ kind: 'ready' }));
