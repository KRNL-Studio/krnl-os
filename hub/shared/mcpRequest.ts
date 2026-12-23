function isLoopbackRedirect(value: string): boolean {
  return /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?(?:[/?]|$)/i.test(value);
}

/** The one address with a scheme of the app's own, compared as it is written. The core has the list (`APP_ADDRESSES`, mcp_config.rs). */
const CURSOR = 'cursor://anysphere.cursor-mcp/oauth/callback';

export function validRedirect(value: unknown): value is string {
  if (value === CURSOR) return true;
  if (
    typeof value !== 'string' ||
    value.length > 2048 ||
    /[\s\\]/.test(value) ||
    [...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
  )
    return false;
  try {
    const url = new URL(value);
    return (
      !!url.hostname &&
      !url.hash &&
      !value.includes('#') &&
      !url.username &&
      !url.password &&
      (url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackRedirect(value)))
    );
  } catch {
    return false;
  }
}

export function knownScopes(value: string | undefined | null): Set<'read' | 'write'> | null {
  if (value === undefined || value === null) return new Set(['read']);
  if (value.length > 1000) return null;
  const known = value.split(/\s+/).filter((scope): scope is 'read' | 'write' => scope === 'read' || scope === 'write');
  return new Set(known.length ? known : ['read']);
}
