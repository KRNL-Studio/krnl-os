// Calls to our sign-in API (server/session.ts), shared by the session client and the sign-in page.

export type User = {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  profilePictureUrl: string | null;
};

/** Calls our sign-in API. Always JSON, so the server can tell our pages from a form on another site. */
export async function authPost(path: string, body: unknown = {}, token?: string) {
  const res = await fetch(`/api/auth/${path}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as { user: User | null; accessToken?: string; error?: string };
  if (!res.ok)
    throw Object.assign(new Error(data.error ?? 'Sign-in is unavailable right now.'), { status: res.status });
  return data;
}
