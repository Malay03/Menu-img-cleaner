export interface ServerConfig { passwordRequired: boolean; uploads: boolean; storage: string }

const KEY = 'mic-access-password';
export const getPassword = () => localStorage.getItem(KEY) || '';
export const setPassword = (p: string) => (p ? localStorage.setItem(KEY, p) : localStorage.removeItem(KEY));

export class AuthError extends Error {}

/** fetch() that sends the team password and turns error responses into readable Errors. */
export async function api(url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const pw = getPassword();
  if (pw) headers.set('x-access-password', pw);
  const r = await fetch(url, { ...init, headers });
  if (r.ok) return r;
  const j = await r.json().catch(() => ({} as { error?: string; needPassword?: boolean }));
  if (r.status === 401 && j.needPassword) throw new AuthError(j.error || 'Password needed');
  throw new Error(j.error || `Request failed (${r.status})`);
}

export async function loadConfig(): Promise<ServerConfig> {
  try {
    const r = await fetch('/api/config');
    if (r.ok) return await r.json();
  } catch { /* fall through */ }
  return { passwordRequired: false, uploads: false, storage: 'none' };
}

export async function checkPassword(password: string): Promise<boolean> {
  const r = await fetch('/api/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
  if (r.status === 429) throw new Error((await r.json().catch(() => ({}))).error || 'Too many attempts');
  return r.ok;
}

/** Uploads a cleaned photo and returns its public link. */
export async function uploadImage(blob: Blob, name: string): Promise<string> {
  const r = await api('/api/uploads?name=' + encodeURIComponent(name), {
    method: 'POST', headers: { 'Content-Type': blob.type || 'image/jpeg' }, body: blob,
  });
  return (await r.json()).url;
}
