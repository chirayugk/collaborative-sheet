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

export async function request(path: string, password?: string) {
  const response = await fetch(`${API}${path}`, {
    method: password === undefined ? 'GET' : 'POST',
    credentials: 'include',
    headers: password === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: password === undefined ? undefined : JSON.stringify({ password }),
    cache: 'no-store'
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof result.detail === 'string' ? result.detail : `Request failed (${response.status})`);
  return result;
}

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
