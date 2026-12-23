import { sameSitePath } from '@/pages/returnPath';

/* What a signed-out person was on their way to. It survives the trip to the sign-in page in this tab, and is taken once. */
const CODE = 'atlas.pendingCode';
const PLACE = 'atlas.pendingPlace';

function save(key: string, value: string) {
  try {
    sessionStorage.setItem(key, value);
  } catch {
    /* private mode */
  }
}
function take(key: string): string | null {
  try {
    const value = sessionStorage.getItem(key);
    sessionStorage.removeItem(key);
    return value;
  } catch {
    return null;
  }
}

/** An invite code. */
export const savePendingCode = (code: string) => save(CODE, code);
export const takePendingCode = () => take(CODE);

/** A page of this site. */
export const savePendingPlace = (path: string) => path !== '/' && save(PLACE, path);
export function takePendingPlace(): string | null {
  const path = sameSitePath(take(PLACE) ?? '/');
  return path === '/' || path.startsWith('/signin') ? null : path;
}
