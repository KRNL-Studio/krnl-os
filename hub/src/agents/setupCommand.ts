/** Whether two addresses are the same origin, ignoring a trailing slash. An address that is not a URL is never the same. */
function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * The command that connects a device. The web app and its API share one address, so the command
 * names it once. Only a build pointed at an API somewhere else (VITE_ATLAS_API_URL) names both, which
 * setup.sh and setup.ps1 still accept in that order: <site> <api> <code>.
 */
export function setupCommand({
  origin,
  api,
  code,
  os,
}: {
  origin: string;
  api: string;
  code: string;
  os: 'unix' | 'windows';
}): string {
  const args = sameOrigin(origin, api) ? `${origin} ${code}` : `${origin} ${api} ${code}`;
  return os === 'windows'
    ? `& ([scriptblock]::Create((irm ${origin}/agent/setup.ps1))) ${args}`
    : `curl -fsSL ${origin}/agent/setup.sh | sh -s -- ${args}`;
}
