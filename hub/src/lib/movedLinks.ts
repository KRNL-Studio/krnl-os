import { useEffect } from 'react';
import { useNavigate } from 'react-router';

/**
 * A page keeps the full address of each page it links to. When its workspace moves to another server, those links
 * still name the old one. The workspace's id stays the same and belongs to no other workspace, so a link to it at
 * any address is a link to this one. Answers where it is here, or null for any other link.
 */
export function movedLink(href: string, workspaceId: string, origin = location.origin): URL | null {
  if (!workspaceId) return null;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.origin === origin || (url.protocol !== 'https:' && url.protocol !== 'http:')) return null;
  const root = `/w/${workspaceId}`;
  if (url.pathname !== root && !url.pathname.startsWith(`${root}/`)) return null;
  return new URL(url.pathname + url.search + url.hash, origin);
}

/** A link in a page being edited. The editor opens these itself, as the mouse button comes up, before any click. */
const EDITOR_LINK = '[contenteditable="true"] a[data-inline-content-type="link"]';

/** The editor's `links` option: it opens a link in a new tab, as it does by default, and an old one here. */
export function editorLinks(workspaceId: string) {
  return {
    onClick: (event: MouseEvent) => {
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null;
      if (!link) return false;
      const here = movedLink(link.href, workspaceId);
      if (here) window.open(here.href, '_blank', 'noopener,noreferrer');
      else window.open(link.href, link.target);
      return true;
    },
  };
}

/** Opens links to this workspace's old address here, wherever in the workspace they are. */
export function useMovedLinks(workspaceId: string | undefined) {
  const navigate = useNavigate();
  useEffect(() => {
    if (!workspaceId) return;
    const open = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button > 1) return;
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null;
      const here = link && movedLink(link.href, workspaceId);
      if (!here || (event.button === 0 && link.matches(EDITOR_LINK))) return;
      // Before anything else on the page, which would open the address as it is written.
      event.preventDefault();
      event.stopPropagation();
      const newTab = event.button === 1 || event.metaKey || event.ctrlKey || event.shiftKey || link.target === '_blank';
      if (newTab) window.open(here.href, '_blank', 'noopener,noreferrer');
      else void navigate(here.pathname + here.search + here.hash);
    };
    document.addEventListener('click', open, true);
    document.addEventListener('auxclick', open, true);
    return () => {
      document.removeEventListener('click', open, true);
      document.removeEventListener('auxclick', open, true);
    };
  }, [workspaceId, navigate]);
}
