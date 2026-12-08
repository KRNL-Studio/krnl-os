import { useCallback, useEffect, useRef, useState } from 'react';
import type { Id } from '../../convex/_generated/dataModel';
import { githubPoll, nativeGitHubToken, type GitHubPollStatus } from './nativeGitHub';

/** How often an open GitHub dialog asks the core when it last read GitHub. */
const REFRESH_MS = 30_000;

/**
 * What the desktop's GitHub poller says about a project. `undefined` while asking, `null` where there is no poller
 * (the browser, a remote home, or a desktop core built before it). With `live`, it is asked again every 30 seconds.
 */
export function useGitHubPoll(projectId: Id<'projects'>, enabled: boolean, live = false) {
  const token = nativeGitHubToken();
  const [status, setStatus] = useState<GitHubPollStatus | null | undefined>(token ? undefined : null);
  const [asked, setAsked] = useState(0);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    if (!token || !enabled) return;
    const controller = new AbortController();
    let timer: number | undefined;
    const ask = () => {
      githubPoll(token, projectId, 'pollStatus', controller.signal)
        .then((next) => {
          setStatus(next);
          if (live && next) timer = window.setTimeout(ask, REFRESH_MS);
        })
        .catch(() => {
          // A passing failure keeps what was last shown, and asks again. Only an older core answers null.
          if (controller.signal.aborted) return;
          if (live) timer = window.setTimeout(ask, REFRESH_MS);
        });
    };
    ask();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [token, projectId, enabled, live, asked]);

  const again = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(again.current), []);

  /** Asks the core to read GitHub now, and shows what it says once it has. */
  const checkNow = useCallback(async () => {
    if (!token) return;
    setChecking(true);
    try {
      setStatus(await githubPoll(token, projectId, 'pollNow'));
    } catch {
      // The dialog keeps what it showed; the next refresh says how things stand.
    } finally {
      setChecking(false);
    }
    // The core reads in the background: ask again shortly for the result.
    window.clearTimeout(again.current);
    again.current = window.setTimeout(() => setAsked((n) => n + 1), 3000);
  }, [token, projectId]);

  return { status: token ? status : null, checkNow, checking };
}
