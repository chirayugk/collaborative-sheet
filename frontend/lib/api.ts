const configuredApiUrl = (
  typeof window !== 'undefined' && window.location.hostname.endsWith('.vercel.app')
    ? ''
    : process.env.NEXT_PUBLIC_API_URL?.trim() ?? ''
)
  .replace(/^https?:\/\/https?:\/\//i, 'https://')
  .replace(/\/+$/, '');

export const API = configuredApiUrl === '/'
  ? ''
  : configuredApiUrl.replace(/\/+$/, '');

// WebSockets cannot pass through Vercel rewrites, so they always go straight to the backend.
const DEFAULT_BACKEND_URL = 'https://collaborative-sheet-d6aq.onrender.com';
export const WS_API = (process.env.NEXT_PUBLIC_API_URL?.trim() || (
  typeof window !== 'undefined' && window.location.hostname.endsWith('.vercel.app') ? DEFAULT_BACKEND_URL : ''
))
  .replace(/^https?:\/\/https?:\/\//i, 'https://')
  .replace(/\/+$/, '')
  .replace(/^\/$/, '');


export async function requestJson<T = Record<string, unknown>>(path: string, method = 'GET', data?: unknown): Promise<T> {
  const response = await fetch(`${API}${path}`, {
    method,
    credentials: 'include',
    headers: data === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data),
    cache: 'no-store'
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof result.detail === 'string' ? result.detail : `Request failed (${response.status})`);
  return result as T;
}

export async function uploadImageAsset(sheetId: string, file: File): Promise<string> {
  const response = await fetch(`${API}/api/sheets/${sheetId}/images`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': file.type },
    body: file,
    cache: 'no-store'
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof result.detail === 'string' ? result.detail : `Image upload failed (${response.status})`);
  if (!result || typeof result.id !== 'string' || !/^[a-f0-9]{32}$/.test(result.id)) {
    throw new Error('The server returned an invalid image identifier');
  }
  return result.id;
}
