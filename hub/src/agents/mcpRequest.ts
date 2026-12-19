import { knownScopes, validRedirect } from '../../shared/mcpRequest';

export type McpAuthorizationRequest = {
  clientId: string;
  redirectUri: string;
  resource: string;
  challenge: string;
  responseType: string;
  challengeMethod: string;
  requestedScope: string;
  state: string | null;
};

export function parseMcpAuthorizationRequest(search: string): McpAuthorizationRequest | null {
  if (search.length > 8192) return null;
  const params = new URLSearchParams(search);
  if (new Set(params.keys()).size !== [...params.keys()].length) return null;
  const request = {
    clientId: params.get('client_id') ?? '',
    redirectUri: params.get('redirect_uri') ?? '',
    resource: params.get('resource') ?? '',
    challenge: params.get('code_challenge') ?? '',
    responseType: params.get('response_type') ?? '',
    challengeMethod: params.get('code_challenge_method') ?? '',
    requestedScope: params.get('scope') ?? 'read',
    state: params.get('state'),
  };
  if (
    !/^atlas_client_[A-Za-z0-9_-]{43}$/.test(request.clientId) ||
    !validRedirect(request.redirectUri) ||
    !/^[A-Za-z0-9_-]{43}$/.test(request.challenge) ||
    request.responseType !== 'code' ||
    request.challengeMethod !== 'S256' ||
    !knownScopes(request.requestedScope) ||
    (request.state?.length ?? 0) > 1024
  )
    return null;
  // The resource is optional (RFC 8707); the server checks it against its own MCP endpoint.
  if (request.resource) {
    try {
      const resource = new URL(request.resource);
      if (!validRedirect(request.resource) || resource.pathname.replace(/\/+$/, '') !== '/api/mcp' || resource.search)
        return null;
    } catch {
      return null;
    }
  }
  return request;
}

const PENDING_KEY = 'atlas.pendingMcp';
export function savePendingMcpRequest(search: string): boolean {
  if (!parseMcpAuthorizationRequest(search)) return false;
  try {
    sessionStorage.setItem(PENDING_KEY, JSON.stringify({ search, expiresAt: Date.now() + 10 * 60_000 }));
    return true;
  } catch {
    return false;
  }
}
export function takePendingMcpRequest(): string | null {
  try {
    const raw = sessionStorage.getItem(PENDING_KEY);
    sessionStorage.removeItem(PENDING_KEY);
    if (!raw) return null;
    const pending = JSON.parse(raw) as { search?: unknown; expiresAt?: unknown };
    return typeof pending.search === 'string' &&
      typeof pending.expiresAt === 'number' &&
      pending.expiresAt > Date.now() &&
      parseMcpAuthorizationRequest(pending.search)
      ? `/connect/mcp${pending.search.startsWith('?') ? pending.search : `?${pending.search}`}`
      : null;
  } catch {
    return null;
  }
}

/** Always start from the exact server-validated registered callback. */
export function mcpCallback(
  redirectUri: string,
  state: string | null,
  outcome: { code: string } | { error: 'access_denied' },
  issuer?: string,
): string {
  if (!validRedirect(redirectUri)) throw new Error('Invalid registered callback');
  const url = new URL(redirectUri);
  url.searchParams.delete('code');
  url.searchParams.delete('error');
  url.searchParams.delete('state');
  url.searchParams.delete('iss');
  if ('code' in outcome) url.searchParams.set('code', outcome.code);
  else url.searchParams.set('error', outcome.error);
  if (state !== null) url.searchParams.set('state', state);
  if (issuer !== undefined) url.searchParams.set('iss', issuer);
  return url.href;
}
