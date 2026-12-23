// @vitest-environment happy-dom
// Signing out on purpose forgets the chat drafts kept on this device (src/chat/drafts.ts) and what was being written in About me
// (src/memory/kept.ts), as it forgets staged exports: the next person on a shared computer finds no half-written message. A session that runs out is not a
// sign-out: its drafts stay, so signing back in finds the typing.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

vi.mock('../src/export/staging', () => ({ forgetExports: vi.fn(async () => {}) }));

const { AuthProvider, useAuth } = await import('../src/auth');
const { chatDraftKey, readChatDraft, writeChatDraft } = await import('../src/chat/drafts');

const draft = chatDraftKey('local', 'me1', 'c1');
const about = 'atlas.unsaved.memory.about.u1.x';
const user = { id: 'u1', email: 'asha@example.com', firstName: 'Asha', lastName: null, profilePictureUrl: null };
// A session that ends far off, so nothing asks for another.
const LATER = 4_000_000_000_000;
let auth!: ReturnType<typeof useAuth>;
let session: { user: typeof user | null; accessToken?: string; expiresAt?: number };

const Probe = () => {
  auth = useAuth();
  return null;
};

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.clear();
  sessionStorage.setItem(about, 'In Leeds');
  writeChatDraft(draft, { text: 'Half written', question: false, mentions: [], unsent: [] });
  vi.stubGlobal('fetch', async (url: string) =>
    Response.json(String(url).endsWith('/api/auth/token') ? session : {}),
  );
  vi.spyOn(window.location, 'assign').mockImplementation(() => {});
});

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function signedIn() {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  await act(async () => root.render(createElement(AuthProvider, null, createElement(Probe))));
  await vi.waitFor(() => expect(auth.isLoading).toBe(false));
  return async () => {
    await act(async () => root.unmount());
    host.remove();
  };
}

test('signing out on purpose forgets the chat drafts and the lines of About me on this device', async () => {
  session = { user, accessToken: 't', expiresAt: LATER };
  const close = await signedIn();
  expect(auth.user?.id).toBe('u1');
  expect(readChatDraft(draft)?.text).toBe('Half written');
  await act(() => auth.signOut());
  expect(readChatDraft(draft)).toBeNull();
  expect(sessionStorage.getItem(about)).toBeNull();
  expect(window.location.assign).toHaveBeenCalledWith('/');
  await close();
});

test('a session that runs out keeps them, for when the person signs back in', async () => {
  session = { user: null };
  const close = await signedIn();
  expect(auth.user).toBeNull();
  expect(readChatDraft(draft)?.text).toBe('Half written');
  expect(sessionStorage.getItem(about)).toBe('In Leeds');
  await close();
});
