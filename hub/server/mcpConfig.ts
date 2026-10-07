/** OAuth's issuer and audience come from deployment configuration, never a request. */
export function configuredMcpOrigin(): string {
  const configured = process.env.ATLAS_PUBLIC_URL;
  const development = !process.env.VERCEL && !configured ? process.env.ATLAS_MCP_DEV_ORIGIN : undefined;
  const value = configured ?? development;
  if (!value) throw new Error('Configure ATLAS_PUBLIC_URL for remote MCP');
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/')
    throw new Error('MCP public URL must be an origin');
  if (url.protocol !== 'https:' && !(development && url.protocol === 'http:' && isLoopbackRedirect(value)))
    throw new Error('MCP public URL must use HTTPS');
  return url.origin;
}

function isLoopbackRedirect(value: string): boolean {
  return /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?(?:[/?]|$)/i.test(value);
}

export function validRedirect(value: unknown): value is string {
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

export const mcpResource = () => `${configuredMcpOrigin()}/api/mcp`;
