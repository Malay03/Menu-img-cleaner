import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
import { buildItems, correctedCsv, countImageLinks, guessColumns, parseCsv, type Item, type ParsedCsv } from './lib/csv';
import { WorkerPool } from './lib/pool';
import { api, AuthError, checkPassword, getPassword, loadConfig, setPassword, uploadImage, type ServerConfig } from './lib/api';
import { Compare } from './components/Compare';
import { Icon } from './components/Icon';

type Step = 'upload' | 'setup' | 'run';
type Format = 'jpg' | 'png';
type Filter = 'all' | 'removed' | 'clean' | 'failed';

const FORMATS: Record<Format, { type: string; quality: number; ext: string }> = {
  jpg: { type: 'image/jpeg', quality: 0.92, ext: '.jpg' },
  png: { type: 'image/png', quality: 1, ext: '.png' },
};
const DOWNLOAD_CONCURRENCY = 6;

export default function App() {
  const [step, setStep] = useState<Step>('upload');
  const [csv, setCsv] = useState<ParsedCsv | null>(null);
  const [imageCol, setImageCol] = useState('');
  const [nameCol, setNameCol] = useState('');
  const [format, setFormat] = useState<Format>('jpg');
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');

  const itemsRef = useRef<Item[]>([]);
  const [, setTick] = useState(0);
  const raf = useRef(0);
  const refresh = useCallback(() => {
    if (raf.current) return;
    raf.current = requestAnimationFrame(() => { raf.current = 0; setTick(t => t + 1); });
  }, []);

  const poolRef = useRef<WorkerPool | null>(null);
  const [engine, setEngine] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [running, setRunning] = useState(false);
  const [downloaded, setDownloaded] = useState(false);
  const [filter, setFilter] = useState<Filter>('all');
  const [search, setSearch] = useState('');
  const [compareIdx, setCompareIdx] = useState<number | null>(null);
  const [config, setConfig] = useState<ServerConfig | null>(null);
  const [needPassword, setNeedPassword] = useState(false);
  const [busy, setBusy] = useState<string | null>(null); // label while uploading / zipping

  useEffect(() => {
    loadConfig().then(c => {
      setConfig(c);
      if (c.passwordRequired && !getPassword()) setNeedPassword(true);
    });
  }, []);

  const items = itemsRef.current;
  const fmt = FORMATS[format];

  const showToast = (t: string) => { setToast(t); window.setTimeout(() => setToast(''), 3200); };

  // Warn before leaving with unsaved results
  useEffect(() => {
    const has = items.some(i => i.status === 'removed' || i.status === 'clean');
    if (!has || downloaded) return;
    const h = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  });

  /* ---------------- upload & setup ---------------- */
  async function onFile(file: File) {
    setError('');
    if (!/\.csv$/i.test(file.name) && file.type !== 'text/csv') { setError('Please choose a .csv file.'); return; }
    try {
      const parsed = await parseCsv(file);
      const g = guessColumns(parsed);
      setCsv(parsed); setImageCol(g.image); setNameCol(g.name);
      setStep('setup');
      // start loading the image engine in the background while the user reviews settings
      ensurePool();
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not read that file.'); }
  }

  function ensurePool() {
    if (poolRef.current) return poolRef.current;
    setEngine('loading');
    const pool = new WorkerPool();
    poolRef.current = pool;
    pool.ready.then(() => setEngine('ready'), () => setEngine('error'));
    return pool;
  }

  function reset() {
    if (running) return;
    if (items.some(i => i.output) && !downloaded && !confirm('Start over? Your cleaned photos will be cleared.')) return;
    for (const it of items) for (const u of [it.thumbBefore, it.thumbAfter, it.fullBefore, it.fullAfter]) if (u) URL.revokeObjectURL(u);
    itemsRef.current = [];
    setCsv(null); setStep('upload'); setFilter('all'); setSearch(''); setDownloaded(false); setError('');
  }

  /* ---------------- processing ---------------- */
  async function processItem(pool: WorkerPool, it: Item) {
    try {
      it.status = 'downloading'; it.error = undefined; refresh();
      if (!it.original) {
        const r = await api('/api/image?url=' + encodeURIComponent(it.url));
        it.original = await r.blob();
      }
      it.status = 'processing'; refresh();
      const res = await pool.run({ kind: 'process', bytes: await it.original.arrayBuffer(), type: fmt.type, quality: fmt.quality });
      if (res.kind !== 'done') throw new Error('Unexpected result');
      it.output = res.output;
      it.thumbBefore = URL.createObjectURL(res.thumbBefore);
      it.thumbAfter = URL.createObjectURL(res.thumbAfter);
      it.status = res.removed ? 'removed' : 'clean';
    } catch (e) {
      it.status = 'failed';
      it.error = e instanceof Error ? e.message : String(e);
      if (e instanceof AuthError) { setPassword(''); setNeedPassword(true); }
    }
    refresh();
  }

  async function runItems(list: Item[]) {
    const pool = ensurePool();
    setRunning(true); setDownloaded(false);
    try {
      await pool.ready;
    } catch {
      setRunning(false);
      setError('The image engine could not start in this browser. Please try a recent version of Chrome, Edge, Firefox or Safari.');
      return;
    }
    let next = 0;
    const worker = async () => { while (next < list.length) await processItem(pool, list[next++]); };
    await Promise.all(Array.from({ length: Math.min(DOWNLOAD_CONCURRENCY, list.length) }, worker));
    setRunning(false);
    const failed = list.filter(i => i.status === 'failed').length;
    showToast(failed ? `Done, but ${failed} photo${failed > 1 ? 's' : ''} failed. You can retry them.` : 'All photos are ready to download.');
  }

  function start() {
    if (!csv || !imageCol) return;
    itemsRef.current = buildItems(csv, imageCol, nameCol, fmt.ext);
    setFilter('all');
    setStep('run');
    runItems(itemsRef.current);
  }

  const retryFailed = () => runItems(items.filter(i => i.status === 'failed'));

  async function toggleKeep(it: Item) {
    const keep = !it.keepOriginal;
    if (keep && !it.originalEncoded && it.original) {
      try {
        const res = await poolRef.current!.run({ kind: 'encode', bytes: await it.original.arrayBuffer(), type: fmt.type, quality: fmt.quality });
        if (res.kind === 'encoded') it.originalEncoded = res.output;
      } catch { showToast('Could not switch this photo. Please try again.'); return; }
    }
    it.keepOriginal = keep;
    setDownloaded(false);
    refresh();
  }

  /* ---------------- download ---------------- */
  const stem = (csv?.fileName || 'menu').replace(/\.csv$/i, '');
  const done = items.filter(i => i.status === 'removed' || i.status === 'clean');

  function save(blob: Blob, name: string) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  }

  /** Uploads every cleaned photo that will be linked in the CSV (once per photo). */
  async function ensureUploaded(): Promise<boolean> {
    if (!config?.uploads) return true;
    const todo = items.filter(i => i.status === 'removed' && !i.keepOriginal && !i.publicUrl);
    if (!todo.length) return true;
    let doneCount = 0, failed = 0, next = 0;
    setBusy(`Uploading photos… 0/${todo.length}`);
    const worker = async () => {
      while (next < todo.length) {
        const it = todo[next++];
        try { it.publicUrl = await uploadImage(it.output!, it.file); }
        catch (e) {
          failed++;
          if (e instanceof AuthError) { setPassword(''); setNeedPassword(true); next = todo.length; }
        }
        setBusy(`Uploading photos… ${++doneCount}/${todo.length}`);
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, todo.length) }, worker));
    setBusy(null);
    if (failed) { showToast(`${failed} photo${failed > 1 ? 's' : ''} could not be uploaded. Please try again.`); return false; }
    return true;
  }

  const csvMode = config?.uploads ? 'links' as const : 'files' as const;

  async function downloadCsv() {
    if (!csv || !(await ensureUploaded())) return;
    save(new Blob(['﻿' + correctedCsv(csv, imageCol, items, csvMode)], { type: 'text/csv;charset=utf-8' }), `${stem} (corrected).csv`);
    setDownloaded(true);
  }

  async function downloadZip() {
    if (!csv || !(await ensureUploaded())) return;
    setBusy('Preparing ZIP… 0%');
    try {
      const zip = new JSZip();
      zip.file(`${stem} (corrected).csv`, '﻿' + correctedCsv(csv, imageCol, items, csvMode));
      const folder = zip.folder('images')!;
      for (const it of done) folder.file(it.file, (it.keepOriginal && it.originalEncoded) || it.output!);
      const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' }, m => setBusy(`Preparing ZIP… ${Math.round(m.percent)}%`));
      save(blob, `${stem} (cleaned).zip`);
      setDownloaded(true);
    } finally { setBusy(null); }
  }

  /* ---------------- derived ---------------- */
  const counts = useMemo(() => ({
    all: items.length,
    removed: items.filter(i => i.status === 'removed').length,
    clean: items.filter(i => i.status === 'clean').length,
    failed: items.filter(i => i.status === 'failed').length,
    finished: items.filter(i => ['removed', 'clean', 'failed'].includes(i.status)).length,
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [items, items.map(i => i.status).join()]);

  const shown = items.filter(i =>
    (filter === 'all' || i.status === filter) && (!search || i.name.toLowerCase().includes(search.toLowerCase())));
  const toUpload = items.filter(i => i.status === 'removed' && !i.keepOriginal).length;
  const pct = counts.all ? Math.round(counts.finished / counts.all * 100) : 0;

  return (
    <div className="app">
      <header className="topbar">
        <button className="brand" onClick={reset} disabled={running} aria-label="Menu Image Cleaner home">
          <span className="logo"><Icon name="sparkle" /></span>
          <span>Menu Image Cleaner</span>
        </button>
        {step !== 'upload' && (
          <button className="btn ghost" onClick={reset} disabled={running}>
            <Icon name="refresh" /> Start over
          </button>
        )}
      </header>

      <main className="main">
        {step === 'upload' && <UploadStep onFile={onFile} error={error} />}

        {step === 'setup' && csv && (
          <SetupStep
            csv={csv} imageCol={imageCol} nameCol={nameCol} format={format}
            setImageCol={setImageCol} setNameCol={setNameCol} setFormat={setFormat}
            engine={engine} onStart={start} onChangeFile={reset}
          />
        )}

        {step === 'run' && csv && (
          <>
            <section className="card runhead">
              <div className="runhead-top">
                <div className="runhead-title">
                  <div className="file-icon"><Icon name="file" /></div>
                  <div>
                    <h2>{csv.fileName}</h2>
                    <p className="muted">
                      {running
                        ? engine !== 'ready' ? 'Starting the image engine…' : `Cleaning photos… ${counts.finished} of ${counts.all}`
                        : `${counts.all} photos checked · ${counts.removed} red box${counts.removed === 1 ? '' : 'es'} removed`}
                    </p>
                  </div>
                </div>
                <div className="actions">
                  {counts.failed > 0 && !running && (
                    <button className="btn" onClick={retryFailed}><Icon name="refresh" /> Retry {counts.failed} failed</button>
                  )}
                  <button className="btn" onClick={downloadZip} disabled={running || !done.length || !!busy}>
                    <Icon name="download" /> Images ZIP
                  </button>
                  <button className="btn primary" onClick={downloadCsv} disabled={running || !done.length || !!busy}>
                    {busy ? <span className="spinner light" /> : <Icon name="file" />}
                    {busy || 'Download corrected CSV'}
                  </button>
                </div>
              </div>
              {running && (
                <div className="progress" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
                  <div style={{ width: `${pct}%` }} />
                </div>
              )}
              {!running && done.length > 0 && (
                <p className="hint">
                  <Icon name="info" />
                  {csvMode === 'links' ? (
                    <span><b>Download corrected CSV</b> uploads the {toUpload} cleaned photo{toUpload === 1 ? '' : 's'} and puts
                    their new links in the image column. Photos without a box keep their original link. Import that CSV into your software.
                    Click any photo to compare before and after.</span>
                  ) : (
                    <span>Photo uploads are turned off on this server, so the CSV points at <code>images/&lt;dish name&gt;{fmt.ext}</code> inside
                    the ZIP. Click any photo to compare before and after.</span>
                  )}
                </p>
              )}
            </section>

            {error && <div className="alert">{error}</div>}

            <div className="toolbar">
              <div className="tabs" role="tablist">
                {(['all', 'removed', 'clean', 'failed'] as Filter[]).map(f => (
                  <button key={f} role="tab" aria-selected={filter === f} className={`tab ${filter === f ? 'on' : ''}`} onClick={() => setFilter(f)}>
                    {{ all: 'All', removed: 'Box removed', clean: 'No box', failed: 'Failed' }[f]}
                    <span className="count">{counts[f]}</span>
                  </button>
                ))}
              </div>
              <label className="search">
                <Icon name="search" />
                <input placeholder="Search dishes" value={search} onChange={e => setSearch(e.target.value)} />
              </label>
            </div>

            {shown.length ? (
              <div className="grid">
                {shown.map(it => <Card key={it.idx} it={it} onOpen={() => setCompareIdx(it.idx)} onToggle={() => toggleKeep(it)} />)}
              </div>
            ) : (
              <div className="empty">{search ? 'No dishes match your search.' : filter === 'failed' ? 'No failed photos. 🎉' : 'Nothing here yet.'}</div>
            )}
          </>
        )}
      </main>

      {compareIdx !== null && (
        <Compare
          items={shown.filter(i => i.status === 'removed' || i.status === 'clean')}
          current={compareIdx}
          onChange={setCompareIdx}
          onClose={() => setCompareIdx(null)}
          onToggle={toggleKeep}
        />
      )}

      {needPassword && <PasswordGate onDone={() => setNeedPassword(false)} />}
      {toast && <div className="toast" role="status">{toast}</div>}
    </div>
  );
}

/* ------------------------------------------------------------------ */

function UploadStep({ onFile, error }: { onFile: (f: File) => void; error: string }) {
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <section className="hero">
        <h1>Clean every menu photo in one go</h1>
        <p>Upload your menu CSV. We download each dish photo, remove the red Zomato box, and give you back a corrected CSV with clean images.</p>
      </section>

      <div
        className={`drop ${over ? 'over' : ''}`}
        role="button" tabIndex={0}
        onClick={() => input.current?.click()}
        onKeyDown={e => (e.key === 'Enter' || e.key === ' ') && input.current?.click()}
        onDragOver={e => { e.preventDefault(); setOver(true); }}
        onDragLeave={() => setOver(false)}
        onDrop={e => { e.preventDefault(); setOver(false); const f = e.dataTransfer.files[0]; if (f) onFile(f); }}
      >
        <input ref={input} type="file" accept=".csv,text/csv" hidden onChange={e => { const f = e.target.files?.[0]; if (f) onFile(f); e.target.value = ''; }} />
        <div className="drop-icon"><Icon name="upload" /></div>
        <strong>Drop your CSV file here</strong>
        <span>or <u>browse your computer</u></span>
        <small>Needs a column with image links. The dish name column is used to name each photo.</small>
      </div>
      {error && <div className="alert">{error}</div>}

      <ol className="howto">
        <li><span>1</span><div><b>Upload your CSV</b><p>Any menu export with image links works.</p></div></li>
        <li><span>2</span><div><b>Check the photos</b><p>See before and after for every dish. Keep the original if you prefer.</p></div></li>
        <li><span>3</span><div><b>Download</b><p>Get a ZIP with the corrected CSV and all clean images.</p></div></li>
      </ol>

      <p className="privacy"><Icon name="lock" /> Photos are cleaned inside your browser. Your files are never stored on our server.</p>
    </>
  );
}

function SetupStep(p: {
  csv: ParsedCsv; imageCol: string; nameCol: string; format: Format; engine: string;
  setImageCol: (s: string) => void; setNameCol: (s: string) => void; setFormat: (f: Format) => void;
  onStart: () => void; onChangeFile: () => void;
}) {
  const links = p.imageCol ? countImageLinks(p.csv, p.imageCol) : 0;
  const sample = p.csv.rows.filter(r => /^https?:\/\//i.test((r[p.imageCol] || '').trim())).slice(0, 3);
  return (
    <section className="card setup">
      <div className="filechip">
        <div className="file-icon"><Icon name="file" /></div>
        <div className="grow">
          <b>{p.csv.fileName}</b>
          <span className="muted">{p.csv.rows.length} rows · {p.csv.fields.length} columns</span>
        </div>
        <button className="btn ghost" onClick={p.onChangeFile}>Choose another file</button>
      </div>

      <div className="fields">
        <label className="field">
          <span>Column with image links</span>
          <select value={p.imageCol} onChange={e => p.setImageCol(e.target.value)}>
            <option value="">Select a column…</option>
            {p.csv.fields.map(f => <option key={f} value={f}>{f}</option>)}
          </select>
          <small className={links ? 'ok' : 'bad'}>
            {p.imageCol ? (links ? `${links} image link${links === 1 ? '' : 's'} found` : 'No image links in this column') : 'Pick the column that holds photo URLs'}
          </small>
        </label>
        <label className="field">
          <span>Column with dish names</span>
          <select value={p.nameCol} onChange={e => p.setNameCol(e.target.value)}>
            <option value="">None (use row numbers)</option>
            {p.csv.fields.map(f => <option key={f} value={f}>{f}</option>)}
          </select>
          <small>Each photo is saved as its dish name.</small>
        </label>
        <div className="field">
          <span>Image format</span>
          <div className="segmented" role="radiogroup">
            <button role="radio" aria-checked={p.format === 'jpg'} className={p.format === 'jpg' ? 'on' : ''} onClick={() => p.setFormat('jpg')}>
              <b>JPG</b><small>Smaller files</small>
            </button>
            <button role="radio" aria-checked={p.format === 'png'} className={p.format === 'png' ? 'on' : ''} onClick={() => p.setFormat('png')}>
              <b>PNG</b><small>Highest quality</small>
            </button>
          </div>
        </div>
      </div>

      {sample.length > 0 && (
        <div className="preview">
          <span className="label">Preview</span>
          {sample.map((r, i) => (
            <div key={i} className="preview-row">
              <span className="pname">{(p.nameCol && r[p.nameCol]) || `Row ${p.csv.rows.indexOf(r) + 2}`}</span>
              <span className="purl">{r[p.imageCol]}</span>
            </div>
          ))}
        </div>
      )}

      <div className="setup-foot">
        <span className="muted small">
          {p.engine === 'loading' && <><span className="spinner" /> Loading the image engine…</>}
          {p.engine === 'ready' && <><Icon name="check" /> Image engine ready</>}
          {p.engine === 'error' && <span className="bad">The image engine could not load in this browser.</span>}
        </span>
        <button className="btn primary lg" disabled={!links || p.engine === 'error'} onClick={p.onStart}>
          Clean {links || ''} photo{links === 1 ? '' : 's'} <Icon name="arrow" />
        </button>
      </div>
    </section>
  );
}

function Card({ it, onOpen, onToggle }: { it: Item; onOpen: () => void; onToggle: () => void }) {
  const ready = it.status === 'removed' || it.status === 'clean';
  return (
    <article className={`tile ${it.status}`}>
      {ready ? (
        <button className={`tile-img ${it.status === 'removed' ? 'pair' : ''}`} onClick={onOpen} aria-label={`Compare ${it.name}`}>
          {it.status === 'removed' && (
            <figure><img src={it.thumbBefore} alt="" loading="lazy" /><figcaption>Before</figcaption></figure>
          )}
          <figure>
            <img src={it.keepOriginal ? it.thumbBefore : it.thumbAfter} alt={it.name} loading="lazy" />
            {it.status === 'removed' && <figcaption>{it.keepOriginal ? 'Original' : 'After'}</figcaption>}
          </figure>
        </button>
      ) : (
        <div className="tile-img placeholder">
          {it.status === 'failed' ? <Icon name="alert" /> : <span className="spinner" />}
          <span>{{ pending: 'Waiting…', downloading: 'Downloading…', processing: 'Cleaning…', failed: 'Failed' }[it.status as string]}</span>
        </div>
      )}
      <div className="tile-body">
        <div className="tile-text">
          <b title={it.name}>{it.name}</b>
          <span className={`status ${it.status}`}>
            {it.status === 'removed' && (it.keepOriginal ? 'Using original photo' : 'Red box removed')}
            {it.status === 'clean' && 'No box found · unchanged'}
            {it.status === 'failed' && <span title={it.error}>{it.error}</span>}
          </span>
        </div>
        {it.status === 'removed' && (
          <label className="switch" title="Use the original photo instead of the cleaned one">
            <input type="checkbox" checked={it.keepOriginal} onChange={onToggle} />
            <span className="track"><span /></span>
            <span className="switch-label">Original</span>
          </label>
        )}
      </div>
    </article>
  );
}

function PasswordGate({ onDone }: { onDone: () => void }) {
  const [value, setValue] = useState('');
  const [err, setErr] = useState('');
  const [checking, setChecking] = useState(false);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setChecking(true); setErr('');
    try {
      if (await checkPassword(value)) { setPassword(value); onDone(); }
      else setErr('That password is not right.');
    } catch (x) { setErr(x instanceof Error ? x.message : 'Something went wrong'); }
    setChecking(false);
  }
  return (
    <div className="gate">
      <form className="card gate-card" onSubmit={submit}>
        <div className="drop-icon"><Icon name="lock" /></div>
        <h2>Team password</h2>
        <p className="muted">This tool is private. Enter the password your team shared with you.</p>
        <input type="password" autoFocus value={value} onChange={e => setValue(e.target.value)} placeholder="Password" aria-label="Password" />
        {err && <div className="bad small">{err}</div>}
        <button className="btn primary lg" disabled={!value || checking}>{checking ? 'Checking…' : 'Continue'}</button>
      </form>
    </div>
  );
}
