// A room code typed before signing in survives the sign-in redirect here.
const KEY = 'atlas.pendingCode';

export function savePendingCode(code: string) {
  try { sessionStorage.setItem(KEY, code); } catch { /* private mode */ }
}

export function takePendingCode(): string | null {
  try {
    const c = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
    return c;
  } catch {
    return null;
  }
}
