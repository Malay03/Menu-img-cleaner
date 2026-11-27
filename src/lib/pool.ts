import type { WorkerRequest, WorkerResponse } from './worker';

type Pending = { resolve: (r: WorkerResponse) => void; reject: (e: Error) => void };
type Job = { msg: WorkerRequest; p: Pending };

/** A small pool of image workers. Each loads OpenCV once and handles one image at a time. */
export class WorkerPool {
  private workers: { w: Worker; busy: boolean; ready: boolean }[] = [];
  private queue: Job[] = [];
  private pending = new Map<number, Pending>();
  private nextId = 1;
  readonly ready: Promise<void>;

  constructor(size = Math.max(1, Math.min(4, Math.floor((navigator.hardwareConcurrency || 4) / 2)))) {
    const readies: Promise<void>[] = [];
    for (let i = 0; i < size; i++) {
      const w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
      const slot = { w, busy: false, ready: false };
      readies.push(new Promise((res, rej) => {
        w.addEventListener('error', ev => rej(new Error(ev.message || 'Image engine failed to load')), { once: true });
        w.addEventListener('message', ev => { if (ev.data.kind === 'ready') { slot.ready = true; res(); this.pump(); } });
      }));
      w.addEventListener('message', (ev: MessageEvent<WorkerResponse>) => {
        const d = ev.data;
        if (d.kind === 'ready') return;
        const p = this.pending.get(d.id);
        this.pending.delete(d.id);
        slot.busy = false;
        if (p) d.kind === 'error' ? p.reject(new Error(d.message)) : p.resolve(d);
        this.pump();
      });
      this.workers.push(slot);
    }
    // ready as soon as at least one worker has loaded
    this.ready = Promise.any(readies).catch(() => { throw new Error('The image engine could not load in this browser.'); });
  }

  run(msg: Omit<WorkerRequest, 'id'>): Promise<WorkerResponse> {
    return new Promise((resolve, reject) => {
      const full = { ...msg, id: this.nextId++ } as WorkerRequest;
      this.queue.push({ msg: full, p: { resolve, reject } });
      this.pump();
    });
  }

  private pump() {
    for (const slot of this.workers) {
      if (!this.queue.length) return;
      if (slot.busy || !slot.ready) continue;
      const job = this.queue.shift()!;
      slot.busy = true;
      this.pending.set(job.msg.id, job.p);
      const bytes = (job.msg as { bytes: ArrayBuffer }).bytes;
      slot.w.postMessage(job.msg, [bytes]);
    }
  }

  terminate() { this.workers.forEach(s => s.w.terminate()); }
}
