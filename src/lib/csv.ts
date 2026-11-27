import Papa from 'papaparse';

export interface ParsedCsv {
  fileName: string;
  fields: string[];
  rows: Record<string, string>[];
}

export interface Item {
  idx: number;
  row: number;           // index into rows
  name: string;          // display name (dish)
  url: string;
  file: string;          // file name inside the ZIP (without folder)
  status: 'pending' | 'downloading' | 'processing' | 'removed' | 'clean' | 'failed';
  error?: string;
  keepOriginal: boolean;
  original?: Blob;       // downloaded bytes
  output?: Blob;         // cleaned image in the chosen format
  originalEncoded?: Blob;// original re-encoded in the chosen format (made on demand)
  publicUrl?: string;    // link to the uploaded cleaned photo
  thumbBefore?: string;  // object URLs
  thumbAfter?: string;
  fullBefore?: string;
  fullAfter?: string;
}

export async function parseCsv(file: File): Promise<ParsedCsv> {
  let text: string;
  try { text = await file.text(); }
  catch { throw new Error('Could not open that file. Please choose it again (it may have been moved or is still open in another app).'); }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const res = Papa.parse<Record<string, string>>(text, { header: true, skipEmptyLines: 'greedy' });
  const fields = (res.meta.fields || []).filter(f => f !== '');
  if (!fields.length) throw new Error('This CSV has no header row.');
  if (!res.data.length) throw new Error('This CSV has no data rows.');
  return { fileName: file.name, fields, rows: res.data };
}

const IMAGE_HINTS = ['image', 'image_url', 'imageurl', 'image url', 'img', 'img_url', 'photo', 'photo_url', 'picture', 'thumbnail'];
const NAME_HINTS = ['name', 'item_name', 'item name', 'dish', 'dish_name', 'title', 'product', 'product_name'];

export function guessColumns(csv: ParsedCsv) {
  const norm = (s: string) => s.trim().toLowerCase();
  let image = csv.fields.find(f => IMAGE_HINTS.includes(norm(f)));
  if (!image) {
    // fall back to the column with the most http links that look like images
    let best = 0;
    for (const f of csv.fields) {
      const n = csv.rows.filter(r => /^https?:\/\/\S+\.(jpe?g|png|webp)(\?|$)/i.test((r[f] || '').trim())).length;
      if (n > best) { best = n; image = f; }
    }
  }
  const name = csv.fields.find(f => NAME_HINTS.includes(norm(f)));
  return { image: image || '', name: name || '' };
}

const safe = (s: string) => s.replace(/[\\/:*?"<>|\r\n\t]/g, '').trim().slice(0, 120);

export function buildItems(csv: ParsedCsv, imageCol: string, nameCol: string, ext: string): Item[] {
  const items: Item[] = [];
  const seen = new Set<string>();
  csv.rows.forEach((r, i) => {
    const url = (r[imageCol] || '').trim();
    if (!/^https?:\/\//i.test(url)) return;
    const name = (nameCol && safe(r[nameCol] || '')) || `Row ${i + 2}`;
    let base = name, n = 2;
    while (seen.has(base.toLowerCase())) base = `${name} (${n++})`;
    seen.add(base.toLowerCase());
    items.push({ idx: items.length, row: i, name: base, url, file: base + ext, status: 'pending', keepOriginal: false });
  });
  return items;
}

export function countImageLinks(csv: ParsedCsv, imageCol: string) {
  return csv.rows.filter(r => /^https?:\/\//i.test((r[imageCol] || '').trim())).length;
}

/**
 * Corrected CSV text.
 *  - 'links': photos whose box was removed get their uploaded public link; every other
 *             photo keeps its original link (unchanged rows import exactly as before).
 *  - 'files': image column points at images/<file> inside the ZIP (offline use).
 */
export function correctedCsv(csv: ParsedCsv, imageCol: string, items: Item[], mode: 'links' | 'files'): string {
  const rows = csv.rows.map(r => ({ ...r }));
  for (const it of items) {
    if (mode === 'files') {
      if (it.status === 'removed' || it.status === 'clean') rows[it.row][imageCol] = 'images/' + it.file;
    } else if (it.status === 'removed' && !it.keepOriginal && it.publicUrl) {
      rows[it.row][imageCol] = it.publicUrl;
    }
  }
  return Papa.unparse({ fields: csv.fields, data: rows.map(r => csv.fields.map(f => r[f] ?? '')) }, { newline: '\n' });
}
