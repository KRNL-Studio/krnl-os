/**
 * Whether a sidebar link is the page on screen. Docs also owns About me, the decisions, its folders, tables and
 * canvases, so its link stays lit there. Apps have a link of their own. `to` ends in `/docs` for Docs.
 */
export function navActive(pathname: string, to: string): boolean {
  if (pathname === to || pathname.startsWith(to + '/')) return true;
  if (!to.endsWith('/docs')) return false;
  const root = to.slice(0, -'/docs'.length);
  return ['f', 'databases', 'boards', 'about', 'decided'].some((kind) => `${pathname}/`.startsWith(`${root}/${kind}/`));
}
