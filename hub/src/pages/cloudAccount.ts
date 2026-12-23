import { ConvexError } from 'convex/values';
import type { useConvex } from 'convex/react';

export class CloudSignIn extends Error {
  constructor(readonly href: string) {
    super('Sign in again in your browser. Then return here and choose Delete account again.');
  }
}

type Action = { action: 'leave' | 'cancel' } | { action: 'delete'; confirm: string };

export async function changeCloudAccount(client: ReturnType<typeof useConvex>, action: Action) {
  const response = await client.fetch('/api/cloud/people', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-KRNL-People': '1' },
    body: JSON.stringify(action),
  });
  if (!response.ok) {
    const data = (await response.json().catch(() => null)) as { error?: string; reauth?: string } | null;
    if (action.action === 'delete' && response.status === 403 && data?.reauth) {
      const url = new URL(data.reauth);
      if (url.protocol === 'https:' && url.pathname === '/confirm-account') throw new CloudSignIn(url.href);
    }
    throw new ConvexError(data?.error ?? 'Could not update your account. Open the workspace again to check.');
  }
  if (action.action === 'leave') {
    const { dashboard } = (await response.json()) as { dashboard: string };
    return dashboard;
  }
  // A roster change closes live connections. Read the account again on a new connection.
  window.location.reload();
}
