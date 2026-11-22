export type MemberPublication = { origin: string; workspace: string; signing: boolean };
export type MemberReview = { review: string; site: string; origin: string; project: string; member: string };

export function nativeDevmodeToken() {
  if (typeof window === 'undefined') return undefined;
  const injected = (window as { __KRNL_LOCAL__?: { token: string } }).__KRNL_LOCAL__?.token;
  if (injected || !['127.0.0.1', 'localhost'].includes(location.hostname)) return injected;
  // The desktop bundle can also run in the windowless member's private local console.
  try {
    return sessionStorage.getItem('krnl.local') ?? undefined;
  } catch {
    return undefined;
  }
}

export async function memberRequest<T>(token: string, body?: object, signal?: AbortSignal): Promise<T | null> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch('/api/native/devmode', {
    method: body ? 'POST' : 'GET',
    headers,
    body: body && JSON.stringify(body),
    cache: 'no-store',
    credentials: 'omit',
    mode: 'same-origin',
    redirect: 'error',
    signal,
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('The device did not answer the Dev mode request');
  return (await response.json()) as T;
}
