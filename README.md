# Menu Image Cleaner

Upload a menu CSV → every dish photo is downloaded, the red Zomato box is removed, and you get back a corrected CSV whose image links point at the clean photos.

## How it works

- **Image processing runs in each visitor's browser** (OpenCV compiled to WebAssembly, in Web Workers). Many people can use the site at once without slowing each other down; the server only stores the final cleaned photos so the CSV can link to them.
- **The Node server** (Express) serves the website and `GET /api/image?url=…` downloads a photo on the browser's behalf (image CDNs block direct cross-site reads). It only fetches public http(s) addresses, only returns images (max 20 MB, 20 s timeout), re-checks every redirect, and is rate-limited per visitor.
- **Download corrected CSV** uploads each cleaned photo (`POST /api/uploads`) and writes its public link into the image column, e.g. `https://your-site/i/37aa…/ginger-chai-2-cups.jpg`. Photos without a box, and photos where "Original" is switched on, keep their original link. Every other column is unchanged — so menu software that downloads photos from links can import it directly.
- **Images ZIP** is a backup copy: the same CSV plus an `images/` folder with every photo.

## Run locally

Requires Node 20+.

```bash
npm install
npm run dev        # website on http://localhost:5173 (API on :3001)
```

Production build:

```bash
npm run build
npm start          # http://localhost:3001
```

## Deploy

Any host that runs Node works (it's one long-running process, no database).

**Render** — push this folder to a GitHub repo, then on render.com choose *New → Blueprint* and pick the repo (`render.yaml` is included). Or create a *Web Service* with build command `npm ci && npm run build` and start command `npm start`.

**Railway / Fly.io / a VPS** — use the included `Dockerfile`:

```bash
docker build -t menu-image-cleaner .
docker run -p 3001:3001 -e ACCESS_PASSWORD=choose-one -v menu-photos:/app/uploads menu-image-cleaner
```

### Photo storage (needed for the links in the CSV)

The cleaned photos must live somewhere public so your menu software can download them.

- **Cloudflare R2 (recommended, free up to 10 GB):** in the Cloudflare dashboard create an R2 bucket, turn on its public URL (or connect a domain), and create an API token with *Object Read & Write*. Then set:

  ```
  STORAGE=s3
  S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
  S3_BUCKET=menu-photos
  S3_ACCESS_KEY_ID=...
  S3_SECRET_ACCESS_KEY=...
  PUBLIC_BASE_URL=https://pub-xxxxxxxx.r2.dev     # the bucket's public URL
  ```

  AWS S3 / Backblaze B2 work the same way (for AWS leave `S3_ENDPOINT` empty and set `S3_REGION`).

- **Local disk (`STORAGE=local`, the default):** photos are saved in `UPLOAD_DIR` (default `./uploads`) and served at `/i/...`. Only use this on a server with a **persistent disk** (a VPS, or a Railway/Fly volume). On hosts with temporary disks (e.g. Render's free plan) the files disappear on restart and the CSV links break.

Photos are stored under a hash of their content, so the same photo is never stored twice and links never change.

### Other settings (all optional)

| Variable | Default | Purpose |
|---|---|---|
| `ACCESS_PASSWORD` | *(none)* | Team password. When set, visitors must enter it before using the site, and the download/upload endpoints refuse requests without it. **Strongly recommended** so strangers can't use your server to host images. |
| `PORT` | `3001` | Port to listen on (most hosts set this for you) |
| `ALLOWED_IMAGE_HOSTS` | *(any public host)* | Comma-separated list such as `zmtcdn.com,swiggy.com` to only fetch images from those sites. |
| `PUBLIC_BASE_URL` | *(this site's address)* | With `STORAGE=local`: the site's public address used in CSV links (set it if the server sits behind a proxy that changes the host name). |
| `IMAGE_RATE_PER_MIN` | `300` | Image downloads allowed per visitor per minute |
| `UPLOADS_PER_HOUR` | `1000` | Photo uploads allowed per visitor per hour |
| `MAX_IMAGE_MB` / `MAX_UPLOAD_MB` | `20` / `15` | Size limits |
| `TRUST_PROXY` | `1` | Number of proxies in front of the app (for correct visitor IPs in rate limiting) |

## Tests

`npm run test:parity -- <inputDir> <pythonOutputDir> <outDir>` runs the TypeScript algorithm on a folder of JPEGs in Node and compares the results with the original Python version.

## Project layout

```
server/index.js          Express server: image download, photo upload, password
server/storage.js        Photo storage (S3/R2 or local disk)
src/App.tsx              UI (upload → settings → review → download)
src/components/          Before/after compare viewer, icons
src/lib/boxremover.ts    Red-box detection and removal (OpenCV.js)
src/lib/worker.ts        Web Worker: decode → clean → encode
src/lib/pool.ts          Worker pool
src/lib/csv.ts           CSV parsing, column detection, corrected CSV
src/lib/api.ts           Server calls (password header, uploads)
```
