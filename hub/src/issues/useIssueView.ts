import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { EMPTY_VIEW, parseView, viewQuery, type IssueView } from '../../shared/issueView';

/** Typing in the search box reaches the address after this pause: browsers limit how often an address may change. */
const ADDRESS_DELAY = 300;

/**
 * The view in the address bar this instant. The router shows an address change a moment after the
 * browser has made it, so a second change made inside that moment (two quick taps on checkboxes)
 * would start from the old view and undo the first. The browser's own address is never behind.
 */
const inAddressNow = () => parseView(new URLSearchParams(window.location.search));

/**
 * The issues list's filters and sort, held in the address (`?label=seo&priority=2&sort=due`), so a
 * view can be linked and survives a reload and Back. A change replaces the address instead of adding
 * to the history, so Back leaves the page rather than stepping through every filter tried.
 *
 * The search box keeps its own text and writes it to the address a moment after typing stops. The
 * router applies an address change a little after it is made, so the box follows the address only
 * when the words in it changed and this hook did not write them (Back, a link, a saved view).
 */
export function useIssueView() {
  const [params, setParams] = useSearchParams();
  const fromAddress = useMemo(() => parseView(params), [params]);
  const [text, setText] = useState(fromAddress.q);
  const [wrote, setWrote] = useState(fromAddress.q);
  const [seen, setSeen] = useState(fromAddress.q);
  if (fromAddress.q !== seen) {
    setSeen(fromAddress.q);
    if (fromAddress.q !== wrote) {
      setWrote(fromAddress.q);
      setText(fromAddress.q);
    }
  }

  const filters = useMemo<IssueView>(() => ({ ...fromAddress, q: text.trim() }), [fromAddress, text]);

  const write = useCallback(
    (next: IssueView) => {
      setWrote(next.q.trim());
      setText(next.q);
      setParams(viewQuery(next), { replace: true });
    },
    [setParams],
  );

  useEffect(() => {
    if (text.trim() === fromAddress.q) return;
    const timer = setTimeout(() => write({ ...inAddressNow(), q: text }), ADDRESS_DELAY);
    return () => clearTimeout(timer);
  }, [text, fromAddress.q, write]);

  const set = useCallback(
    (patch: Partial<IssueView>) => write({ ...inAddressNow(), q: text, ...patch }),
    [text, write],
  );
  const clearFilters = useCallback(() => write({ ...EMPTY_VIEW, sort: inAddressNow().sort }), [write]);
  return { filters, text, setText, set, replace: write, clearFilters };
}
