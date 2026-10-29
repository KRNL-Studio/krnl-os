import type { Plugin } from 'vite';

/* WorkOS for the verify instance, so Enable releases can be driven in a browser without a real account.
   Enable releases reads the signed-in person from WorkOS (GET /user_management/users/{id}) to learn their
   email and whether it is verified. Here that one read is answered in this process, for the dev user only,
   and every other request to api.workos.com fails instead of leaving the machine. Only on when the verify
   skill's what changed? fixture is (environment.mjs sets ATLAS_VERIFY_WORKOS_EMAIL then, and no other time). */
export function workosStandIn(): Plugin {
  return {
    name: 'verify-workos-standin',
    apply: 'serve',
    configureServer: install,
    configurePreviewServer: install,
  };
}

function install() {
  const email = process.env.ATLAS_VERIFY_WORKOS_EMAIL;
  const subject = process.env.ATLAS_DEV_AS?.split('|')[1];
  if (!email || !subject) return;
  const real = globalThis.fetch;
  globalThis.fetch = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== 'https://api.workos.com') return real(input, init);
    if (url.pathname === `/user_management/users/${subject}`)
      return Response.json({ object: 'user', id: subject, email, email_verified: true, first_name: 'Verify', last_name: 'Owner' });
    return Response.json({ code: 'entity_not_found', message: 'The verify stand-in knows one user' }, { status: 404 });
  };
}
