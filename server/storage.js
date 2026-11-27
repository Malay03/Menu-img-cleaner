/**
 * Where cleaned photos are stored so the corrected CSV can link to them.
 *   STORAGE=s3     → any S3-compatible bucket (Cloudflare R2, AWS S3, Backblaze B2, …)
 *   STORAGE=local  → a folder on this server, served at /i/... (default; fine on a VPS
 *                    with a persistent disk, NOT on hosts with temporary disks)
 *   STORAGE=none   → uploads disabled (CSV will contain ZIP-relative paths)
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { S3Client, PutObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';

const kind = (process.env.STORAGE || (process.env.S3_BUCKET ? 's3' : 'local')).toLowerCase();

export const storageKind = kind;
export const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR || 'uploads');

let s3 = null;
if (kind === 's3') {
  for (const v of ['S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'PUBLIC_BASE_URL']) {
    if (!process.env[v]) throw new Error(`STORAGE=s3 needs the ${v} environment variable`);
  }
  s3 = new S3Client({
    region: process.env.S3_REGION || 'auto',
    endpoint: process.env.S3_ENDPOINT || undefined,
    forcePathStyle: !!process.env.S3_ENDPOINT,
    credentials: { accessKeyId: process.env.S3_ACCESS_KEY_ID, secretAccessKey: process.env.S3_SECRET_ACCESS_KEY },
  });
}

/**
 * Saves the bytes under `key` (content-addressed, so the same photo is stored once)
 * and returns its public URL. `baseUrl` is this site's origin, used for local storage.
 */
export async function saveImage(key, bytes, contentType, baseUrl) {
  if (kind === 's3') {
    const Bucket = process.env.S3_BUCKET;
    const exists = await s3.send(new HeadObjectCommand({ Bucket, Key: key })).then(() => true, () => false);
    if (!exists) {
      await s3.send(new PutObjectCommand({
        Bucket, Key: key, Body: bytes, ContentType: contentType,
        CacheControl: 'public, max-age=31536000, immutable',
      }));
    }
    return `${process.env.PUBLIC_BASE_URL.replace(/\/+$/, '')}/${encodeKey(key)}`;
  }
  if (kind === 'local') {
    const file = path.join(UPLOAD_DIR, ...key.split('/'));
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, bytes, { flag: 'wx' }).catch(e => { if (e.code !== 'EEXIST') throw e; });
    const base = (process.env.PUBLIC_BASE_URL || baseUrl).replace(/\/+$/, '');
    return `${base}/i/${encodeKey(key)}`;
  }
  throw Object.assign(new Error('Photo uploads are turned off on this server'), { status: 503 });
}

const encodeKey = key => key.split('/').map(encodeURIComponent).join('/');
