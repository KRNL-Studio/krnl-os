/** Whether this browser had a signed-in session last time. It decides, before any code loads,
 *  whether "/" shows the static landing page or boots the app. The app keeps a flag in
 *  localStorage; the server also sets a readable cookie when someone signs in (server/session.ts),
 *  which covers coming back from Google or GitHub before the app has ever run. */
const HINT = 'atlas.session';
const HINT_COOKIE = 'krnl_signed_in';

const hintCookie = () => {
  try {
    return document.cookie.split(';').some((c) => c.trim() === `${HINT_COOKIE}=1`);
  } catch {
    return false;
  }
};

export const hasSession = () => {
  try {
    if (localStorage.getItem(HINT) === '1') return true;
  } catch {
    /* storage blocked: the cookie still answers */
  }
  return hintCookie();
};

export const markSession = (on: boolean) => {
  try {
    if (on) localStorage.setItem(HINT, '1');
    else localStorage.removeItem(HINT);
  } catch {
    /* private mode: the spinner is the fallback */
  }
  if (!on && hintCookie()) document.cookie = `${HINT_COOKIE}=; Path=/; Max-Age=0; Secure; SameSite=Lax`;
};
