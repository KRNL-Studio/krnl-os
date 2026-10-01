/** Whether this browser had a signed-in session last time. It decides, before any code loads,
 *  whether "/" shows the static landing page or boots the app. */
const HINT = 'atlas.session';

export const hasSession = () => {
  try {
    return localStorage.getItem(HINT) === '1';
  } catch {
    return false;
  }
};

export const markSession = (on: boolean) => {
  try {
    if (on) localStorage.setItem(HINT, '1');
    else localStorage.removeItem(HINT);
  } catch {
    /* private mode: the spinner is the fallback */
  }
};
