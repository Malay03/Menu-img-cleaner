/**
 * Menu Image Cleaner server.
 *  - Serves the built React app (dist/).
 *  - GET /api/image?url=...  fetches a remote image for the browser (image hosts such as
 *    Zomato's CDN don't allow cross-origin reads). Guarded against SSRF and abuse:
 *    http(s) only, public IPs only, image content types only, size + time limits, rate limit.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import { saveImage, storageKind, UPLOAD_DIR } from './storage.js';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = Number(process.env.PORT || 3001);
const MAX_BYTES = Number(process.env.MAX_IMAGE_MB || 20) * 1024 * 1024;
const TIMEOUT_MS = 20_000;
// Optional comma-separated allowlist, e.g. "zmtcdn.com,swiggy.com". Empty = any public host.
const ALLOWED_HOSTS = (process.env.ALLOWED_IMAGE_HOSTS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', Number(process.env.TRUST_PROXY ?? 1));

app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
  });
  next();
});

app.get('/api/health', (_req, res) => res.json({ ok: true }));

/* ---------- optional team password ---------- */
const PASSWORD = process.env.ACCESS_PASSWORD || '';
function passwordOk(given) {
  if (!PASSWORD) return true;
  const a = crypto.createHash('sha256').update(String(given || '')).digest();
  const b = crypto.createHash('sha256').update(PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}
const authLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false,
  message: { error: 'Too many attempts. Please wait 15 minutes.' } });
function requirePassword(req, res, next) {
  if (passwordOk(req.get('x-access-password'))) return next();
  res.status(401).json({ error: 'Wrong or missing password', needPassword: true });
}

app.get('/api/config', (_req, res) => res.json({ passwordRequired: !!PASSWORD, uploads: storageKind !== 'none', storage: storageKind }));
app.post('/api/auth', authLimiter, express.json({ limit: '2kb' }), (req, res) =>
  passwordOk(req.body?.password) ? res.json({ ok: true }) : res.status(401).json({ error: 'That password is not right' }));

/* ---------- cleaned photo uploads ---------- */
const uploadLimiter = rateLimit({
  windowMs: 60 * 60_000,
  limit: Number(process.env.UPLOADS_PER_HOUR || 1000),
  standardHeaders: 'draft-8', legacyHeaders: false,
  message: { error: 'Upload limit reached. Please try again in an hour.' },
});
const MAX_UPLOAD = Number(process.env.MAX_UPLOAD_MB || 15) * 1024 * 1024;

app.post('/api/uploads', uploadLimiter, requirePassword,
  express.raw({ type: ['image/jpeg', 'image/png'], limit: MAX_UPLOAD }),
  async (req, res) => {
    try {
      const buf = req.body;
      if (!Buffer.isBuffer(buf) || !buf.length) throw httpError(400, 'Send a JPG or PNG image');
      const isJpg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
      const isPng = buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      if (!isJpg && !isPng) throw httpError(415, 'Only JPG and PNG images can be uploaded');
      const ext = isJpg ? 'jpg' : 'png';
      const slug = String(req.query.name || 'photo').replace(/\.[a-z0-9]+$/i, '')
        .toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'photo';
      const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 24);
      const key = `${hash}/${slug}.${ext}`;
      const url = await saveImage(key, buf, isJpg ? 'image/jpeg' : 'image/png', `${req.protocol}://${req.get('host')}`);
      res.json({ url });
    } catch (e) {
      if (!res.headersSent) res.status(e.status || 500).json({ error: e.status ? e.message : 'Could not save the photo' });
      if (!e.status) console.error('upload failed', e);
    }
  });

// Locally stored photos (STORAGE=local)
app.use('/i', (req, res, next) => { res.set('Access-Control-Allow-Origin', '*'); next(); },
  express.static(UPLOAD_DIR, { immutable: true, maxAge: '1y', index: false, dotfiles: 'deny' }),
  (_req, res) => res.status(404).end());

const imageLimiter = rateLimit({
  windowMs: 60_000,
  limit: Number(process.env.IMAGE_RATE_PER_MIN || 300),
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many image requests. Please wait a minute and try again.' },
});

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19));
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return isPrivateIp(v.slice(7));
  return v === '::' || v === '::1' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80') || v.startsWith('ff');
}

async function assertPublicUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw httpError(400, 'Not a valid URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw httpError(400, 'Only http(s) links are supported');
  if (u.username || u.password) throw httpError(400, 'Links with credentials are not allowed');
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (ALLOWED_HOSTS.length && !ALLOWED_HOSTS.some(h => host === h || host.endsWith('.' + h)))
    throw httpError(403, `Images from ${host} are not allowed on this server`);
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true }).catch(() => []);
  if (!addrs.length) throw httpError(400, `Could not find host ${host}`);
  if (addrs.some(a => isPrivateIp(a.address))) throw httpError(403, 'That address is not allowed');
  return u;
}

function httpError(status, message) { return Object.assign(new Error(message), { status }); }

app.get('/api/image', imageLimiter, requirePassword, async (req, res) => {
  try {
    let url = await assertPublicUrl(String(req.query.url || ''));
    let r;
    // follow up to 3 redirects manually so every hop is checked
    for (let hop = 0; ; hop++) {
      r = await fetch(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MenuImageCleaner/1.0)', Accept: 'image/*' },
      });
      if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
        if (hop >= 3) throw httpError(502, 'Too many redirects');
        url = await assertPublicUrl(new URL(r.headers.get('location'), url).toString());
        continue;
      }
      break;
    }
    if (!r.ok) throw httpError(502, `Image host answered ${r.status}`);
    const type = (r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!type.startsWith('image/') || type === 'image/svg+xml') throw httpError(415, 'That link is not an image');
    const len = Number(r.headers.get('content-length') || 0);
    if (len > MAX_BYTES) throw httpError(413, 'Image is too large');

    const chunks = []; let total = 0;
    for await (const chunk of r.body) {
      total += chunk.length;
      if (total > MAX_BYTES) throw httpError(413, 'Image is too large');
      chunks.push(chunk);
    }
    res.set({ 'Content-Type': type, 'Cache-Control': 'private, max-age=3600' });
    res.send(Buffer.concat(chunks));
  } catch (e) {
    const status = e.status || (e.name === 'TimeoutError' ? 504 : 502);
    const msg = e.status ? e.message : e.name === 'TimeoutError' ? 'Image host took too long' : 'Could not download the image';
    if (!res.headersSent) res.status(status).json({ error: msg });
  }
});

// Static frontend
const dist = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');
app.use('/assets', express.static(path.join(dist, 'assets'), { immutable: true, maxAge: '1y' }));
app.use(express.static(dist, { maxAge: '1h', index: false }));
app.get(/^\/(?!api\/).*/, (_req, res, next) => {
  res.sendFile(path.join(dist, 'index.html'), err => err && next());
});
app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

app.listen(PORT, () => console.log(`Menu Image Cleaner listening on http://localhost:${PORT}`));
